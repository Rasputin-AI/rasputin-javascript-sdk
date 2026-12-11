import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	bundlers,
	copyFixtureApp,
	deploy,
	entryOf,
	temporaryDirectory,
	usePrebuiltPricing,
} from './builds';

type Report = Array<{
	message: string;
	frames: Array<{ function?: string; source?: { packageName?: string }; column?: number }>;
	calls?: Array<{ function?: string; params?: unknown[]; args?: unknown[] }>;
}>;

const runtimes = ['node', process.execPath] as const;

const withoutColumns = (report: Report) =>
	report.map((event) => ({
		...event,
		frames: event.frames.map(({ column, ...frame }) => frame),
	}));

const directories: string[] = [];
const baselines = new Map<string, Report>();
let harness = '';
let nodeLoader = '';

const run = (command: string[], directory: string): Report => {
	const result = Bun.spawnSync(command, { cwd: directory });
	const output = result.stdout.toString();
	const report = output.split('\n').find((line) => line.startsWith('REPORT '));
	if (!report) throw new Error(`${output}\n${result.stderr.toString()}`);

	return JSON.parse(report.slice('REPORT '.length)) as Report;
};

const compile = async (entrypoint: string, outdir: string, target: 'node' | 'bun' = 'node') => {
	const built = await Bun.build({
		entrypoints: [entrypoint],
		outdir,
		target,
		naming: '[name].mjs',
	});
	if (!built.success) throw new AggregateError(built.logs, `${entrypoint} did not build`);
};

beforeAll(async () => {
	// Laid out like the published packages, so that the loaders leave this folder uninstrumented.
	const tools = temporaryDirectory();
	const sdk = join(tools, 'sdk');
	const loaders = join(sdk, 'node/dist/instrument');
	const sources = join(import.meta.dir, '../../src/instrument');
	await compile(join(import.meta.dir, 'harness.ts'), sdk);
	await compile(join(sources, 'node.ts'), loaders);
	await compile(join(sources, 'bun.ts'), loaders, 'bun');
	harness = join(sdk, 'harness.mjs');

	// Unbundled is the source run as written, with the SDK's loader instrumenting it.
	const project = copyFixtureApp();
	const source = join(project, 'src/main.ts');
	nodeLoader = pathToFileURL(join(loaders, 'node.mjs')).href;
	const nodeFlags = ['--enable-source-maps', '--experimental-strip-types', '--import', nodeLoader];
	const bunFlags = ['--preload', join(loaders, 'bun.mjs')];
	baselines.set('node', run(['node', ...nodeFlags, harness, source], project));
	baselines.set(process.execPath, run([process.execPath, ...bunFlags, harness, source], project));

	directories.push(tools, project);
}, 60_000);

afterAll(() => {
	for (const directory of directories) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe('unbundled app', () => {
	// The other builds are compared with this one, so first make sure it holds what we care about.
	test('reports function names, packages and argument names', () => {
		const report = baselines.get('node') ?? [];
		const frames = report.flatMap((event) => event.frames);
		const calls = report.flatMap((event) => event.calls ?? []);

		expect(report).toHaveLength(7);
		expect(frames.map((frame) => frame.function)).toContain('OrderService.find');
		expect(frames.map((frame) => frame.source?.packageName)).toContain('@shop/pricing');
		expect(calls.find((call) => call.function === 'find')).toMatchObject({
			params: [{ kind: 'identifier', name: 'id' }],
			args: ['ord_1'],
		});
	});
});

describe('a workspace package used through its build output', () => {
	test.each([
		'rolldown',
		'rollup',
		'vite 6',
		'vite 8',
		'tsdown',
		'esbuild',
		'tsup',
	] as const)('%s: still reports its original source', async (bundler) => {
		const project = copyFixtureApp();
		usePrebuiltPricing(project);
		// Said out loud, because tsup writes no source maps unless asked.
		await bundlers[bundler](project, { sourcemap: true });
		const deployed = deploy(project);
		directories.push(project, deployed);

		const report = run(['node', harness, entryOf(deployed)], deployed);

		expect(withoutColumns(report)).toEqual(withoutColumns(baselines.get('node') ?? []));
	}, 60_000);
});

describe('a bundled app that is still started with the loader', () => {
	test.each(['rolldown', 'esbuild'] as const)('%s: records every call once', async (bundler) => {
		const project = copyFixtureApp();
		await bundlers[bundler](project);
		const deployed = deploy(project);
		directories.push(project, deployed);

		const report = run(['node', '--import', nodeLoader, harness, entryOf(deployed)], deployed);

		expect(withoutColumns(report)).toEqual(withoutColumns(baselines.get('node') ?? []));
	}, 60_000);
});

describe('error columns', () => {
	test.each(['rolldown', 'esbuild'] as const)('%s: points at the exact place', async (bundler) => {
		const project = copyFixtureApp();
		await bundlers[bundler](project);
		const deployed = deploy(project);
		directories.push(project, deployed);

		const report = run(['node', harness, entryOf(deployed)], deployed);

		// `new Error` in the first scenario, counted from zero.
		expect(report[0]?.frames[0]?.column).toBe(16);
	}, 60_000);
});

const builds = [
	{ bundler: 'rolldown', minify: false, runtimes },
	{ bundler: 'rolldown', minify: true, runtimes },
	{ bundler: 'rollup', minify: false, runtimes: ['node'] },
	{ bundler: 'vite 6', minify: false, runtimes: ['node'] },
	{ bundler: 'vite 6', minify: true, runtimes: ['node'] },
	{ bundler: 'vite 8', minify: false, runtimes: ['node'] },
	{ bundler: 'vite 8', minify: true, runtimes: ['node'] },
	{ bundler: 'tsdown', minify: false, runtimes: ['node'] },
	{ bundler: 'tsdown', minify: true, runtimes: ['node'] },
	{ bundler: 'esbuild', minify: false, runtimes },
	{ bundler: 'esbuild', minify: true, runtimes },
	{ bundler: 'tsup', minify: false, runtimes: ['node'], sourcemap: true },
	{ bundler: 'tsup', minify: true, runtimes: ['node'], sourcemap: true },
] as const;

for (const build of builds) {
	const label = build.minify ? 'minified' : 'bundled';

	describe(`${build.bundler}, ${label}`, () => {
		test('reports the same as the unbundled app', async () => {
			const project = copyFixtureApp();
			const sourcemap = 'sourcemap' in build ? build.sourcemap : undefined;
			await bundlers[build.bundler](project, { minify: build.minify, sourcemap });
			const deployed = deploy(project);
			directories.push(project, deployed);

			for (const runtime of build.runtimes) {
				const report = run([runtime, harness, entryOf(deployed)], deployed);

				expect(withoutColumns(report)).toEqual(withoutColumns(baselines.get(runtime) ?? []));
			}
		}, 60_000);
	});
}
