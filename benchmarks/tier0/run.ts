import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { arch, cpus, loadavg, platform, release, totalmem } from 'node:os';
import { join, relative, resolve } from 'node:path';
import * as esbuild from 'esbuild';
import { type Analysis, analyze, parseGateConfig, slopeIncreaseDetected } from './analyze.ts';
import { type Injection, selectCases } from './cases.ts';
import {
	type ArmDescription,
	type ControlOutcome,
	type HostDescription,
	type RunDescription,
	reportMarkdown,
} from './report.ts';
import { resolveSdkModulePath, SDK_MODULE_PATHS, type SdkModuleId } from './sdk-modules.ts';
import type { WorkerJob, WorkerOptions, WorkerResult } from './worker.ts';

type Runtime = 'bun' | 'node';

type Args = {
	baselineRef: string;
	baselineRoot: string | null;
	rounds: number;
	cases: string[];
	runtime: Runtime;
	controls: boolean;
	out: string | null;
	build: boolean;
	caseBudgetMs: number;
};

const sdkRoot = resolve(import.meta.dir, '..', '..');
const tier0Dir = join(sdkRoot, 'benchmarks', 'tier0');

const parseArgs = (argv: string[]): Args => {
	const args: Args = {
		baselineRef: 'HEAD',
		baselineRoot: null,
		rounds: 4,
		cases: [],
		runtime: 'bun',
		controls: false,
		out: null,
		build: true,
		caseBudgetMs: 3_000,
	};
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index]!;
		const value = () => {
			const next = argv[index + 1];
			if (next === undefined || next.startsWith('--')) throw new Error(`${token} requires a value`);
			index += 1;
			return next;
		};
		switch (token) {
			case '--baseline':
				args.baselineRef = value();
				break;
			case '--baseline-root':
				args.baselineRoot = resolve(value());
				break;
			case '--rounds':
				args.rounds = Number(value());
				break;
			case '--cases':
				args.cases = value()
					.split(',')
					.map((item) => item.trim())
					.filter(Boolean);
				break;
			case '--runtime': {
				const runtime = value();
				if (runtime !== 'bun' && runtime !== 'node')
					throw new Error('--runtime must be bun or node');
				args.runtime = runtime;
				break;
			}
			case '--controls':
				args.controls = true;
				break;
			case '--out':
				args.out = resolve(value());
				break;
			case '--no-build':
				args.build = false;
				break;
			case '--case-budget-ms':
				args.caseBudgetMs = Number(value());
				break;
			default:
				throw new Error(`unknown option ${token}`);
		}
	}
	if (!Number.isInteger(args.rounds) || args.rounds < 2)
		throw new Error('--rounds must be an integer of at least 2');
	if (!Number.isFinite(args.caseBudgetMs) || args.caseBudgetMs < 500)
		throw new Error('--case-budget-ms must be at least 500');
	return args;
};

const exec = async (command: string[], options: { cwd: string; inherit?: boolean }) => {
	const proc = Bun.spawn(command, {
		cwd: options.cwd,
		stdout: options.inherit ? 'inherit' : 'pipe',
		stderr: options.inherit ? 'inherit' : 'pipe',
		stdin: 'ignore',
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		options.inherit ? Promise.resolve('') : new Response(proc.stdout).text(),
		options.inherit ? Promise.resolve('') : new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0)
		throw new Error(`${command.join(' ')} exited ${exitCode}\n${stderr || stdout}`);
	return stdout.trim();
};

const git = (root: string, ...args: string[]) => exec(['git', ...args], { cwd: root });

const describeArm = async (
	label: string,
	root: string,
	inject: string | null,
): Promise<ArmDescription> => {
	try {
		const gitSha = await git(root, 'rev-parse', 'HEAD');
		// Preparing an arm rewrites the lockfile and the generated sdk-meta files; neither is source.
		const status = await git(
			root,
			'status',
			'--porcelain',
			'--untracked-files=no',
			'--',
			'.',
			':!bun.lock',
			':!*/src/sdk-meta.ts',
		);
		return { label, root, gitSha, dirty: status.length > 0, inject };
	} catch {
		return { label, root, gitSha: null, dirty: null, inject };
	}
};

const describeHost = (): HostDescription => ({
	platform: platform(),
	release: release(),
	arch: arch(),
	cpuModel: cpus()[0]?.model.trim() ?? 'unknown',
	cpuCount: cpus().length,
	totalMemoryBytes: totalmem(),
	loadAverageAtStart: loadavg(),
});

// Raw worker output is the authoritative record; the checksum file lets a reader verify that a
// report or analysis was derived from exactly these files.
const writeChecksums = (outDir: string) => {
	const files: string[] = [];
	const walk = (directory: string) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (!entry.name.endsWith('.mjs') && entry.name !== 'checksums.sha256') files.push(path);
		}
	};
	walk(outDir);
	const lines = files
		.sort()
		.map(
			(path) =>
				`${createHash('sha256').update(readFileSync(path)).digest('hex')}  ${relative(outDir, path).replaceAll('\\', '/')}`,
		);
	writeFileSync(join(outDir, 'checksums.sha256'), `${lines.join('\n')}\n`);
};

const newestMtime = (directory: string): number => {
	let newest = 0;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs);
	}
	return newest;
};

// node/src imports @rasputin-ai/core through the built dist, so a stale dist would measure old code.
const ensureCoreBuilt = async (root: string, log: (message: string) => void) => {
	const coreRoot = existsSync(join(root, 'packages', 'core', 'package.json'))
		? join(root, 'packages', 'core')
		: join(root, 'core');
	const dist = join(coreRoot, 'dist', 'index.js');
	if (existsSync(dist) && statSync(dist).mtimeMs >= newestMtime(join(coreRoot, 'src'))) return;
	log(`building @rasputin-ai/core dist in ${root}`);
	await exec(['bun', join(root, 'scripts', 'build-package.ts'), coreRoot], {
		cwd: root,
		inherit: true,
	});
};

const prepareBaselineWorktree = async (ref: string, log: (message: string) => void) => {
	const sha = await git(sdkRoot, 'rev-parse', '--verify', `${ref}^{commit}`);
	const directory = join(sdkRoot, 'artifacts', 'tier0', 'worktrees', sha);
	if (!existsSync(join(directory, 'package.json'))) {
		log(`creating baseline worktree for ${ref} (${sha.slice(0, 12)})`);
		mkdirSync(join(sdkRoot, 'artifacts', 'tier0', 'worktrees'), { recursive: true });
		await git(sdkRoot, 'worktree', 'prune');
		await git(sdkRoot, 'worktree', 'add', '--detach', directory, sha);
	}
	if (!existsSync(join(directory, 'node_modules'))) {
		log('installing baseline dependencies');
		try {
			await exec(['bun', 'install', '--frozen-lockfile'], { cwd: directory, inherit: true });
		} catch {
			// Historical commits can carry a lockfile that lags package.json; exact pins still apply.
			log(
				'baseline lockfile is out of sync with its package.json; installing without --frozen-lockfile',
			);
			await exec(['bun', 'install'], { cwd: directory, inherit: true });
		}
	}
	return directory;
};

const bundleWorker = async (root: string, outDir: string) => {
	const present = (Object.keys(SDK_MODULE_PATHS) as SdkModuleId[]).filter(
		(id) => resolveSdkModulePath(root, SDK_MODULE_PATHS[id]) !== undefined,
	);
	const specifier = (path: string) => JSON.stringify(path.replaceAll('\\', '/'));
	const entry = [
		`import { runWorker } from ${specifier(join(tier0Dir, 'worker.ts'))};`,
		...present.map((id) => {
			const relative = resolveSdkModulePath(root, SDK_MODULE_PATHS[id]);
			if (!relative) throw new Error(`missing ${SDK_MODULE_PATHS[id]}`);
			return `import * as ${id} from ${specifier(join(root, relative))};`;
		}),
		`const modules = { ${(Object.keys(SDK_MODULE_PATHS) as SdkModuleId[]).map((id) => `${id}: ${present.includes(id) ? id : 'null'}`).join(', ')} };`,
		'await runWorker(modules, JSON.parse(process.argv[2]));',
		'',
	].join('\n');
	const outfile = join(outDir, `worker-${Bun.hash(root).toString(16)}.mjs`);
	await esbuild.build({
		stdin: { contents: entry, resolveDir: root, loader: 'ts', sourcefile: 'tier0-entry.ts' },
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'es2022',
		external: ['bun'],
		// typescript is CommonJS: it requires builtins lazily and reads __filename, neither of which
		// exists in ESM output, so the bundle provides them.
		banner: {
			js: [
				"import { createRequire as __tier0CreateRequire } from 'node:module';",
				"import { fileURLToPath as __tier0FileUrlToPath } from 'node:url';",
				"import { dirname as __tier0Dirname } from 'node:path';",
				'const require = __tier0CreateRequire(import.meta.url);',
				'const __filename = __tier0FileUrlToPath(import.meta.url);',
				'const __dirname = __tier0Dirname(__filename);',
			].join('\n'),
		},
		outfile,
		logLevel: 'silent',
	});
	return {
		outfile,
		missing: (Object.keys(SDK_MODULE_PATHS) as SdkModuleId[]).filter((id) => !present.includes(id)),
	};
};

const runWorkerProcess = async (
	bundle: string,
	runtime: Runtime,
	options: WorkerOptions,
): Promise<WorkerResult> => {
	const command =
		runtime === 'bun'
			? ['bun', bundle, JSON.stringify(options)]
			: ['node', bundle, JSON.stringify(options)];
	const proc = Bun.spawn(command, {
		cwd: options.root,
		stdout: 'inherit',
		stderr: 'inherit',
		stdin: 'ignore',
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`worker exited ${exitCode} for ${options.root}`);
	return JSON.parse(readFileSync(options.outFile, 'utf8')) as WorkerResult;
};

type Arm = { label: string; root: string; bundle: string; inject: Injection | null };

// Each case runs in a fresh process per arm, and the two arms run back to back for that case, so
// host drift lands on both arms alike and no case inherits JIT or heap state from another.
const runRounds = async (
	arms: { baseline: Arm; comparison: Arm },
	rounds: number,
	options: {
		runtime: Runtime;
		cases: string[];
		outDir: string;
		tag: string;
		caseBudgetMs: number;
		log: (message: string) => void;
	},
) => {
	const results: Record<'baseline' | 'comparison', WorkerResult[]> = {
		baseline: [],
		comparison: [],
	};
	const jobs: WorkerJob[] = [
		...selectCases(options.cases).map(
			(definition): WorkerJob => ({ kind: 'case', id: definition.id }),
		),
		{ kind: 'tripwires' },
	];
	for (let round = 1; round <= rounds; round++) {
		const order: Array<'baseline' | 'comparison'> =
			round % 2 === 1 ? ['comparison', 'baseline'] : ['baseline', 'comparison'];
		options.log(
			`${options.tag} round ${round}/${rounds}: ${jobs.length} jobs × ${order.join(' then ')}`,
		);
		for (const job of jobs) {
			for (const role of order) {
				const arm = arms[role];
				const rawDir = join(options.outDir, 'raw', options.tag, `round-${round}`, role);
				mkdirSync(rawDir, { recursive: true });
				results[role].push(
					await runWorkerProcess(arm.bundle, options.runtime, {
						root: arm.root,
						inject: arm.inject,
						job,
						outFile: join(rawDir, `${job.kind === 'case' ? job.id : 'tripwires'}.json`),
						caseBudgetMs: options.caseBudgetMs,
					}),
				);
			}
		}
	}
	return results;
};

const positiveControls: Array<{
	inject: Injection;
	cases: string[];
	expect: (analysis: Analysis) => {
		expected: string[];
		observed: string[];
		ok: boolean;
		reason: string;
	};
}> = [
	{
		inject: 'serialize-cost',
		cases: ['M1'],
		expect: (analysis) => {
			const cases = analysis.cases.filter(
				(item) => item.mechanism === 'M1' && item.status !== 'unavailable',
			);
			const failed = cases.filter((item) => item.status === 'fail');
			const ok = cases.length > 0 && failed.length >= Math.ceil(cases.length * 0.8);
			return {
				expected: ['≥80% of M1 ratio gates'],
				observed: failed.map((item) => item.id),
				ok,
				reason: `${failed.length}/${cases.length} M1 gates failed under a 2x injected serializer cost`,
			};
		},
	},
	{
		inject: 'call-cost',
		cases: ['M2'],
		expect: (analysis) => {
			const failed = analysis.cases.filter(
				(item) => item.mechanism === 'M2' && item.status === 'fail',
			);
			return {
				expected: ['≥1 M2 ratio gate'],
				observed: failed.map((item) => item.id),
				ok: failed.length >= 1,
				reason: `${failed.length} M2 gates failed under an injected per-call cost`,
			};
		},
	},
	{
		inject: 'transform-superlinear',
		cases: ['M5'],
		expect: (analysis) =>
			sweepIncreaseOutcome(analysis, 'transform.functions', 'one extra power of file size'),
	},
	{
		inject: 'error-linear',
		cases: ['M4'],
		expect: (analysis) =>
			sweepIncreaseOutcome(
				analysis,
				'error.snapshot.manifest',
				'half an extra power of manifest size',
			),
	},
];

// Only the slope change between arms proves detection; the absolute slope limit would also fire
// on a working tree that is already superlinear without any injection.
const sweepIncreaseOutcome = (analysis: Analysis, group: string, injected: string) => {
	const sweep = analysis.sweeps.find((item) => item.group === group);
	const ok = sweep !== undefined && slopeIncreaseDetected(sweep.slopeIncrease, sweep.gate);
	const increase = sweep?.slopeIncrease;
	return {
		expected: [`${group} slope increase`],
		observed: ok ? [group] : [],
		ok,
		reason: increase
			? `slope change ${increase.estimate.toFixed(2)} [${increase.lower99.toFixed(2)}, ${increase.upper99.toFixed(2)}] under ${injected}`
			: `${group} sweep did not produce a slope change under ${injected}`,
	};
};

const main = async () => {
	const startedAt = new Date().toISOString();
	const host = describeHost();
	const args = parseArgs(Bun.argv.slice(2));
	if (selectCases(args.cases).length === 0)
		throw new Error(`--cases ${args.cases.join(',')} selects no case`);
	const log = (message: string) => console.log(`[tier0] ${message}`);
	const outDir =
		args.out ?? join(sdkRoot, 'artifacts', 'tier0', new Date().toISOString().replaceAll(':', '-'));
	mkdirSync(join(outDir, 'raw'), { recursive: true });
	const gates = parseGateConfig(JSON.parse(readFileSync(join(tier0Dir, 'gates.json'), 'utf8')));
	const baselineRoot = args.baselineRoot ?? (await prepareBaselineWorktree(args.baselineRef, log));
	if (args.build) {
		await ensureCoreBuilt(sdkRoot, log);
		await ensureCoreBuilt(baselineRoot, log);
	}
	log('bundling workers');
	const comparisonBundle = await bundleWorker(sdkRoot, outDir);
	const baselineBundle = await bundleWorker(baselineRoot, outDir);
	for (const [label, bundle] of [
		['comparison', comparisonBundle],
		['baseline', baselineBundle],
	] as const) {
		if (bundle.missing.length > 0)
			log(
				`${label} arm lacks ${bundle.missing.join(', ')}; dependent cases will report unavailable`,
			);
	}
	const comparison: Arm = {
		label: 'comparison (working tree)',
		root: sdkRoot,
		bundle: comparisonBundle.outfile,
		inject: null,
	};
	const baseline: Arm = {
		label: `baseline (${args.baselineRoot ? 'root' : args.baselineRef})`,
		root: baselineRoot,
		bundle: baselineBundle.outfile,
		inject: null,
	};
	const runOptions = {
		runtime: args.runtime,
		cases: args.cases,
		outDir,
		caseBudgetMs: args.caseBudgetMs,
		log,
	};
	const results = await runRounds({ baseline, comparison }, args.rounds, {
		...runOptions,
		tag: 'main',
	});
	const analysis = analyze(results.baseline, results.comparison, gates);

	const controls: ControlOutcome[] = [];
	if (args.controls) {
		const controlRounds = Math.max(2, Math.ceil(args.rounds / 2));
		const negative = await runRounds(
			{ baseline: comparison, comparison: { ...comparison, label: 'comparison again' } },
			controlRounds,
			{ ...runOptions, tag: 'negative' },
		);
		const negativeAnalysis = analyze(negative.baseline, negative.comparison, gates);
		// Identical arms can only be told apart by gates that compare the arms; absolute slope limits
		// describe the working tree itself and are not harness false positives.
		const negativeFailures = [
			...negativeAnalysis.cases.filter((item) => item.status === 'fail').map((item) => item.id),
			...negativeAnalysis.sweeps
				.filter((item) => slopeIncreaseDetected(item.slopeIncrease, item.gate))
				.map((item) => item.group),
		];
		controls.push({
			kind: 'negative',
			inject: null,
			expectedFailures: [],
			observedFailures: negativeFailures,
			ok: negativeFailures.length === 0,
			reason:
				negativeFailures.length === 0
					? 'no false positives comparing the working tree with itself'
					: 'the harness flagged a difference between identical arms',
		});
		writeFileSync(
			join(outDir, 'control-negative.json'),
			JSON.stringify({ raw: negative, analysis: negativeAnalysis }, null, 2),
		);
		for (const control of positiveControls) {
			if (
				args.cases.length > 0 &&
				!control.cases.some((mechanism) => args.cases.includes(mechanism))
			)
				continue;
			const injected: Arm = {
				...comparison,
				label: `comparison + ${control.inject}`,
				inject: control.inject,
			};
			const raw = await runRounds({ baseline: comparison, comparison: injected }, 2, {
				...runOptions,
				cases: control.cases,
				tag: `positive-${control.inject}`,
			});
			const positiveAnalysis = analyze(raw.baseline, raw.comparison, gates);
			const outcome = control.expect(positiveAnalysis);
			controls.push({
				kind: 'positive',
				inject: control.inject,
				expectedFailures: outcome.expected,
				observedFailures: outcome.observed,
				ok: outcome.ok,
				reason: outcome.reason,
			});
			writeFileSync(
				join(outDir, `control-positive-${control.inject}.json`),
				JSON.stringify({ raw, analysis: positiveAnalysis }, null, 2),
			);
		}
	}

	const runtimeVersion = results.comparison[0]?.runtime ?? {
		name: args.runtime,
		version: 'unknown',
	};
	const description: RunDescription = {
		runtime: runtimeVersion,
		rounds: args.rounds,
		command: ['bun', 'benchmarks/tier0/run.ts', ...Bun.argv.slice(2)],
		startedAt,
		finishedAt: new Date().toISOString(),
		host,
		baseline: await describeArm(baseline.label, baseline.root, null),
		comparison: await describeArm(comparison.label, comparison.root, null),
		controls,
		harnessValid: controls.every((control) => control.ok),
	};
	const markdown = reportMarkdown(analysis, description);
	writeFileSync(
		join(outDir, 'result.json'),
		JSON.stringify({ args, gates, run: description, raw: results, analysis }, null, 2),
	);
	writeFileSync(join(outDir, 'report.md'), markdown);
	writeChecksums(outDir);
	console.log(markdown);
	log(`artifacts: ${outDir}`);
	if (!description.harnessValid) process.exitCode = 2;
	else if (analysis.verdict === 'fail') process.exitCode = 1;
};

await main().catch((error) => {
	console.error(
		`[tier0] fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
	);
	process.exitCode = 1;
});
