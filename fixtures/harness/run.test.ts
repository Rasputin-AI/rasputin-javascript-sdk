import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	assertFrameHygiene,
	assertVendorFramesNotInApp,
	countPartialResolutionWarnings,
	countSourceMapWarnings,
} from './assertions';

type IngestBody = {
	events: {
		type: string;
		message: string;
		resolution?: 'exact' | 'partial' | 'none';
		stack_frames: {
			filename: string;
			function?: string;
			lineno?: number;
			in_app: boolean;
		}[];
		runtime_state?: {
			execution: { kind: string; name?: string };
			functions: Array<{ functionId: string; name: string }>;
			events: Array<{
				type: string;
				callId?: number;
				parentCallId?: number;
				functionId?: string;
				args?: unknown[];
			}>;
		};
	}[];
};

type Variant = {
	name: string;
	runtime: 'bun' | 'node';
	entry: string;
	expect: 'exact' | 'none';
	expectWarning?: boolean;
	probePath?: string;
	cwd?: string;
	env?: Record<string, string>;
	preRun?: () => void | Promise<void>;
	skipIf?: () => boolean;
	/** Excluded from cross-variant fingerprint stability (different repoRoot shape). */
	skipFingerprintGroup?: boolean;
};

const harnessDir = fileURLToPath(new URL('.', import.meta.url));
const fixtureRoot = join(harnessDir, '..');
const repoRoot = join(fixtureRoot, '..');
const vendorRoot = join(fixtureRoot, 'dist', 'vendor', '@rasputin-ai');
const targetBunBinary = process.env.RASPUTIN_BUN_BINARY?.trim() || 'bun';
const expectedBunVersion = process.env.RASPUTIN_EXPECTED_BUN_VERSION?.trim();
const childTimeoutMs = 20_000;

const installVendorModules = (outDir: string) => {
	const target = join(outDir, 'node_modules', '@rasputin-ai');
	rmSync(target, { recursive: true, force: true });
	mkdirSync(target, { recursive: true });
	cpSync(join(vendorRoot, 'core'), join(target, 'core'), { recursive: true });
	cpSync(join(vendorRoot, 'node'), join(target, 'node'), { recursive: true });
};

const runtimeVersion = (binary: string) => {
	try {
		const proc = Bun.spawnSync([binary, '--version'], { stdout: 'pipe', stderr: 'ignore' });
		if (proc.exitCode !== 0) return undefined;
		return proc.stdout.toString().trim();
	} catch {
		return undefined;
	}
};

const targetBunVersion = runtimeVersion(targetBunBinary);
const hasBun = targetBunVersion !== undefined;
const hasNode = runtimeVersion('node') !== undefined;
const hasTsx = runtimeVersion('tsx') !== undefined;

const variants: Variant[] = [
	{
		name: 'bun-native',
		runtime: 'bun',
		entry: 'src/index.ts',
		expect: 'exact',
		skipIf: () => !hasBun,
	},
	{
		name: 'bun-nomap',
		runtime: 'bun',
		entry: 'dist/bun-nomap/index.js',
		expect: 'none',
		expectWarning: true,
		skipIf: () => !hasBun,
	},
	{
		name: 'bun-map',
		runtime: 'bun',
		entry: 'dist/bun-map/index.js',
		expect: 'exact',
		skipIf: () => !hasBun,
	},
	{
		name: 'bun-inline',
		runtime: 'bun',
		entry: 'dist/bun-inline/index.js',
		expect: 'exact',
		skipIf: () => !hasBun,
	},
	{
		name: 'tsc-nomap',
		runtime: 'node',
		entry: 'dist/tsc-nomap/index.js',
		expect: 'none',
		expectWarning: true,
		skipIf: () => !hasNode,
	},
	{
		name: 'tsc-map',
		runtime: 'node',
		entry: 'dist/tsc-map/index.js',
		expect: 'exact',
		skipIf: () => !hasNode,
	},
	{
		name: 'tsc-inline',
		runtime: 'node',
		entry: 'dist/tsc-inline/index.js',
		expect: 'exact',
		skipIf: () => !hasNode,
	},
	{
		name: 'esbuild-map',
		runtime: 'node',
		entry: 'dist/esbuild-map/index.js',
		expect: 'exact',
		skipIf: () => !hasNode,
	},
	{
		name: 'esbuild-external',
		runtime: 'node',
		entry: 'dist/esbuild-external/index.js',
		expect: 'exact',
		skipIf: () => !hasNode,
	},
	{
		name: 'tsx-native',
		runtime: 'bun',
		entry: 'src/index.ts',
		expect: 'exact',
		env: { RASPUTIN_RUNTIME: 'tsx' },
		skipIf: () => !hasTsx,
	},
	{
		name: 'monorepo-repo-root',
		runtime: 'bun',
		entry: 'src/index.ts',
		expect: 'exact',
		probePath: 'fixtures/src/thrower.ts',
		env: { FIXTURE_REPO_ROOT: repoRoot },
		skipIf: () => !hasBun,
		skipFingerprintGroup: true,
	},
];

const probeLine = async (): Promise<number> => {
	const src = await Bun.file(join(fixtureRoot, 'src/thrower.ts')).text();
	const index = src.split('\n').findIndex((line) => line.includes("'FIXTURE_PROBE'"));
	if (index < 0) throw new Error('FIXTURE_PROBE not found in thrower.ts');
	return index + 1;
};

const runVariant = async (
	variant: Variant,
	apiUrl: string,
): Promise<{ event: IngestBody['events'][0]; exitCode: number; stderr: string }> => {
	const entry = join(variant.cwd ?? fixtureRoot, variant.entry);
	if (!existsSync(entry)) {
		throw new Error(`missing build output: ${entry} — run bun run build`);
	}

	await variant.preRun?.();

	const receivedBefore = received.length;
	const runtime = variant.env?.RASPUTIN_RUNTIME === 'tsx' ? 'tsx' : variant.runtime;
	const runtimeBinary = runtime === 'bun' ? targetBunBinary : runtime;
	const args = [runtimeBinary, entry];
	console.log(`[fixtures] starting ${variant.name} with ${runtimeBinary}`);

	const proc = Bun.spawn(args, {
		cwd: variant.cwd ?? fixtureRoot,
		env: {
			...process.env,
			...variant.env,
			RASPUTIN_API_URL: apiUrl,
			FIXTURE_REPO_ROOT: variant.env?.FIXTURE_REPO_ROOT ?? fixtureRoot,
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});

	let timedOut = false;
	// A hard kill keeps one broken target runtime from wedging an entire matrix job.
	// The harness runs on the pinned modern Bun, so this watchdog remains reliable
	// even when the SDK compatibility target is an older Bun release.
	const killTimer = setTimeout(() => {
		timedOut = true;
		console.error(`[fixtures] ${variant.name} exceeded ${childTimeoutMs}ms; killing it`);
		proc.kill(9);
	}, childTimeoutMs);
	let exitCode: number;
	let stdout: string;
	let stderr: string;
	try {
		[exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
	} finally {
		clearTimeout(killTimer);
	}
	console.log(`[fixtures] completed ${variant.name} with exit code ${exitCode}`);

	if (timedOut) {
		throw new Error(
			`${variant.name}: timed out after ${childTimeoutMs}ms (stdout: ${stdout.slice(0, 300)}, stderr: ${stderr.slice(0, 500)})`,
		);
	}

	const ingest = received.slice(receivedBefore).find((body) => body.events.length > 0);
	if (!ingest?.events[0]) {
		throw new Error(
			`${variant.name}: no ingest event captured (exit ${exitCode}, stdout: ${stdout.slice(0, 300)}, stderr: ${stderr.slice(0, 500)})`,
		);
	}

	return { event: ingest.events[0], exitCode, stderr };
};

const assertVariant = (
	variant: Variant,
	event: IngestBody['events'][0],
	exitCode: number,
	stderr: string,
	expectedLine: number,
) => {
	expect(exitCode).toBe(0);
	expect(event.message).toBe('FIXTURE_PROBE');
	expect(event.type).toBe('Error');
	expect(event.stack_frames.length).toBeGreaterThan(0);
	assertFrameHygiene(event.stack_frames);

	const runtimeState = event.runtime_state;
	expect(runtimeState?.execution).toEqual({
		kind: 'custom',
		name: 'manual-recorder-fixture',
	});
	const idFor = (name: string) =>
		runtimeState?.functions.find((definition) => definition.name === name)?.functionId;
	const failEnter = runtimeState?.events.find(
		(runtimeEvent) =>
			runtimeEvent.type === 'function_enter' && runtimeEvent.functionId === idFor('failFixture'),
	);
	const loadEnter = runtimeState?.events.find(
		(runtimeEvent) =>
			runtimeEvent.type === 'function_enter' &&
			runtimeEvent.functionId === idFor('loadFixtureValue'),
	);
	expect(failEnter?.args).toEqual(['fixture-value']);
	expect(loadEnter).toMatchObject({
		args: ['fixture-value'],
		parentCallId: failEnter?.callId,
	});
	expect(
		runtimeState?.events.some(
			(runtimeEvent) =>
				runtimeEvent.type === 'function_exit' && runtimeEvent.callId === loadEnter?.callId,
		),
	).toBeTrue();
	expect(
		runtimeState?.events.some(
			(runtimeEvent) =>
				runtimeEvent.type === 'function_throw' && runtimeEvent.callId === failEnter?.callId,
		),
	).toBeTrue();

	if (variant.expectWarning) {
		expect(countSourceMapWarnings(stderr)).toBe(1);
	} else {
		expect(countSourceMapWarnings(stderr)).toBe(0);
		expect(countPartialResolutionWarnings(stderr)).toBe(0);
	}

	const probePath = variant.probePath ?? 'src/thrower.ts';

	if (variant.expect === 'exact') {
		expect(event.resolution).toBe('exact');

		const probe = event.stack_frames.find(
			(frame) => frame.in_app && frame.filename.endsWith('thrower.ts'),
		);
		expect(probe).toBeDefined();
		expect(probe?.filename).toBe(probePath);
		expect(probe?.lineno).toBe(expectedLine);
		expect(probe?.function ?? '').toContain('throwProbe');
		assertVendorFramesNotInApp(event.stack_frames);
	} else {
		expect(event.resolution).toBe('none');
		const generated = event.stack_frames.filter((frame) => frame.in_app);
		expect(generated.length).toBeGreaterThan(0);
		for (const frame of generated) {
			expect(frame.filename).toMatch(/^dist\//);
		}
	}
};

const received: IngestBody[] = [];
let server: ReturnType<typeof Bun.serve> | undefined;

beforeAll(async () => {
	if (!targetBunVersion) {
		throw new Error(`target Bun is not executable: ${targetBunBinary}`);
	}
	if (expectedBunVersion && targetBunVersion !== expectedBunVersion) {
		throw new Error(
			`expected target Bun ${expectedBunVersion}, received ${targetBunVersion} from ${targetBunBinary}`,
		);
	}
	console.log(
		`[fixtures] harness Bun ${Bun.version}; target Bun ${targetBunVersion} (${targetBunBinary})`,
	);

	server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === '/ingest') {
				let body: IngestBody;
				if (req.headers.get('content-encoding') === 'gzip') {
					const raw = Buffer.from(await req.arrayBuffer());
					body = JSON.parse(Bun.gunzipSync(new Uint8Array(raw)).toString());
				} else {
					body = (await req.json()) as IngestBody;
				}
				received.push(body);
				return Response.json({
					ok: true,
					received: body.events.length,
					projectId: 'fixture-project',
					organizationId: 'fixture-org',
					results: [],
				});
			}
			// Drain leftover POSTs. An unread keep-alive body hangs Node fetch
			// against this Bun server, so the fixture never reaches process.exit(0).
			await req.arrayBuffer();
			if (url.pathname === '/deploy') {
				return Response.json({ ok: true });
			}
			if (url.pathname === '/ingest/functionMetrics') {
				return new Response(null, { status: 204 });
			}
			return new Response('not found', { status: 404 });
		},
	});
});

afterAll(async () => {
	await server?.stop(true);
});

describe('fixture build matrix', () => {
	let expectedLine = 0;
	let apiUrl = '';
	const fingerprintCaptures: {
		variant: string;
		expect: 'exact' | 'none';
		fingerprint: string;
	}[] = [];

	beforeAll(async () => {
		expectedLine = await probeLine();
		if (!server) throw new Error('mock server not started');
		apiUrl = `http://127.0.0.1:${server.port}`;
	});

	const groupingKey = (event: IngestBody['events'][0]) => {
		const frames = event.stack_frames
			.filter((frame) => frame.in_app)
			// Bun keeps the createScope callback on Error.stack; V8 omits it.
			.slice(0, 2)
			.map((frame) => `${frame.filename}:${frame.function ?? ''}`)
			.join('|');
		return `${event.type}\n${frames}`;
	};

	const recordFingerprint = (
		variant: Pick<Variant, 'name' | 'expect' | 'skipFingerprintGroup'>,
		event: IngestBody['events'][0],
	) => {
		if (variant.skipFingerprintGroup) return;
		fingerprintCaptures.push({
			variant: variant.name,
			expect: variant.expect,
			fingerprint: groupingKey(event),
		});
	};

	for (const variant of variants) {
		test(variant.name, async () => {
			if (variant.skipIf?.()) {
				console.warn(`[fixtures] skipping ${variant.name} — runtime not on PATH`);
				return;
			}

			const { event, exitCode, stderr } = await runVariant(variant, apiUrl);
			assertVariant(variant, event, exitCode, stderr, expectedLine);
			recordFingerprint(variant, event);
		}, 60_000);
	}

	test('tsc-map-stripped', async () => {
		if (!hasNode) return;

		const mapDir = join(fixtureRoot, 'dist/tsc-map');
		const maps = ['index.js.map', 'thrower.js.map'];
		const backups = new Map<string, string>();
		for (const name of maps) {
			const path = join(mapDir, name);
			if (existsSync(path)) backups.set(path, readFileSync(path, 'utf8'));
		}

		try {
			for (const path of backups.keys()) rmSync(path);
			const { event, exitCode, stderr } = await runVariant(
				{
					name: 'tsc-map-stripped',
					runtime: 'node',
					entry: 'dist/tsc-map/index.js',
					expect: 'none',
					expectWarning: true,
				},
				apiUrl,
			);
			assertVariant(
				{
					name: 'tsc-map-stripped',
					runtime: 'node',
					entry: '',
					expect: 'none',
					expectWarning: true,
				},
				event,
				exitCode,
				stderr,
				expectedLine,
			);
			recordFingerprint({ name: 'tsc-map-stripped', expect: 'none' }, event);
		} finally {
			for (const [path, contents] of backups) writeFileSync(path, contents);
		}
	}, 60_000);

	test('tsc-map-relocated-with-sources', async () => {
		if (!hasNode) return;

		const temp = mkdtempSync(join(tmpdir(), 'rasputin-fixture-'));
		try {
			cpSync(join(fixtureRoot, 'src'), join(temp, 'src'), { recursive: true });
			cpSync(join(fixtureRoot, 'dist/tsc-map'), join(temp, 'dist/tsc-map'), { recursive: true });
			installVendorModules(join(temp, 'dist/tsc-map'));

			const variant = {
				name: 'tsc-map-relocated-with-sources',
				runtime: 'node' as const,
				entry: 'dist/tsc-map/index.js',
				expect: 'exact' as const,
				cwd: temp,
				env: { FIXTURE_REPO_ROOT: temp },
			};
			const { event, exitCode, stderr } = await runVariant(variant, apiUrl);
			assertVariant(
				{ name: variant.name, runtime: 'node', entry: '', expect: 'exact' },
				event,
				exitCode,
				stderr,
				expectedLine,
			);
			recordFingerprint(variant, event);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	}, 60_000);

	test('esbuild-map-relocated-dist-only', async () => {
		if (!hasNode) return;

		const temp = mkdtempSync(join(tmpdir(), 'rasputin-esbuild-only-'));
		try {
			const dist = join(temp, 'dist', 'esbuild-map');
			mkdirSync(dist, { recursive: true });
			cpSync(join(fixtureRoot, 'dist/esbuild-map/index.js'), join(dist, 'index.js'));
			cpSync(join(fixtureRoot, 'dist/esbuild-map/index.js.map'), join(dist, 'index.js.map'));

			const variant = {
				name: 'esbuild-map-relocated-dist-only',
				runtime: 'node' as const,
				entry: 'dist/esbuild-map/index.js',
				expect: 'exact' as const,
				cwd: temp,
				env: { FIXTURE_REPO_ROOT: temp },
			};
			const { event, exitCode, stderr } = await runVariant(variant, apiUrl);
			assertVariant(
				{ name: variant.name, runtime: 'node', entry: '', expect: 'exact' },
				event,
				exitCode,
				stderr,
				expectedLine,
			);
			recordFingerprint(variant, event);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	}, 60_000);

	test('esbuild-map-relocated-flat-downgrades-to-partial', async () => {
		if (!hasNode) return;

		const temp = mkdtempSync(join(tmpdir(), 'rasputin-esbuild-flat-'));
		try {
			cpSync(join(fixtureRoot, 'dist/esbuild-map/index.js'), join(temp, 'index.js'));
			cpSync(join(fixtureRoot, 'dist/esbuild-map/index.js.map'), join(temp, 'index.js.map'));

			const { event, exitCode, stderr } = await runVariant(
				{
					name: 'esbuild-map-relocated-flat',
					runtime: 'node',
					entry: 'index.js',
					expect: 'exact',
					cwd: temp,
					env: { FIXTURE_REPO_ROOT: temp },
				},
				apiUrl,
			);

			expect(exitCode).toBe(0);
			expect(event.resolution).toBe('partial');
			expect(countSourceMapWarnings(stderr)).toBe(0);
			expect(countPartialResolutionWarnings(stderr)).toBe(1);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	}, 60_000);

	test('tsc-map-enable-source-maps', async () => {
		if (!hasNode) return;

		const { event, exitCode, stderr } = await runVariant(
			{
				name: 'tsc-map-enable-source-maps',
				runtime: 'node',
				entry: 'dist/tsc-map/index.js',
				expect: 'exact',
				env: { NODE_OPTIONS: '--enable-source-maps' },
			},
			apiUrl,
		);
		assertVariant(
			{ name: 'tsc-map-enable-source-maps', runtime: 'node', entry: '', expect: 'exact' },
			event,
			exitCode,
			stderr,
			expectedLine,
		);
		recordFingerprint({ name: 'tsc-map-enable-source-maps', expect: 'exact' }, event);
	}, 60_000);

	test('exact variants share one fingerprint', () => {
		const exact = fingerprintCaptures.filter((capture) => capture.expect === 'exact');
		if (exact.length < 2) return;

		const fingerprints = new Set(exact.map((capture) => capture.fingerprint));
		expect(fingerprints.size).toBe(1);
	});

	test('none variants fingerprint differently from exact', () => {
		const exact = fingerprintCaptures.filter((capture) => capture.expect === 'exact');
		const none = fingerprintCaptures.filter((capture) => capture.expect === 'none');
		if (exact.length === 0 || none.length === 0) return;

		const exactFingerprint = exact[0]?.fingerprint;
		expect(exactFingerprint).toBeDefined();
		for (const capture of none) {
			expect(capture.fingerprint).not.toBe(exactFingerprint);
		}
	});
});
