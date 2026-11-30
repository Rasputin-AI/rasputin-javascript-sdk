/**
 * Cross-runtime contract test for the production startup adapters. Stack/source-map fixtures live in
 * a separate suite; this harness is deliberately focused on whether transformed application code
 * behaves normally and produces the same useful runtime state on supported Node and Bun versions.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type RuntimeEvent = {
	type: string;
	functionId?: string;
	callId?: number;
	parentCallId?: number;
	args?: unknown[];
	returnValue?: unknown;
	error?: { name?: string; message?: string; stack?: string };
};

type RuntimeState = {
	version: number;
	captureProfile: {
		source: string;
		functionBoundaries: string;
		functionValues: string;
		timings: string;
	};
	functions: Array<{
		functionId: string;
		name: string;
		source?: { packageName?: string; packageRelativePath: string; line?: number; column?: number };
		params?: Array<{ kind: string; name?: string }>;
	}>;
	execution: {
		kind: string;
		name?: string;
		request?: { method?: string; route?: string; status?: number };
	};
	events: RuntimeEvent[];
	truncated?: { eventsDropped: number };
};

type IngestBody = {
	events: Array<{ message?: string; runtime_state?: RuntimeState }>;
};

type ManifestUpload = {
	release?: string;
	manifest?: {
		schema_version?: number;
		sources?: Array<{ packageName?: string; packageRelativePath?: string }>;
	};
};

type Scenario = {
	name: 'generic' | 'elysia' | 'decorators' | 'standard-decorators' | 'linked-workspace';
	probeMessage: string;
	adapterPackage: '@rasputin-ai/node' | '@rasputin-ai/elysia';
	workspace?: 'standard';
	installation?: 'published' | 'linked-workspace';
};

type Capture = {
	state: RuntimeState;
	stdout: string;
	manifests: ManifestUpload[];
};

const fixtureRoot = fileURLToPath(new URL('..', import.meta.url));
const sdkRoot = join(fixtureRoot, '../..');
const received: IngestBody[] = [];
const manifests: ManifestUpload[] = [];
let server: ReturnType<typeof Bun.serve> | undefined;
let fixtureWorkspace = '';
let linkedFixtureWorkspace = '';
let packDirectory = '';

const scenarios: Scenario[] = [
	{
		name: 'generic',
		probeMessage: 'AUTO_GENERIC_PROBE:42',
		adapterPackage: '@rasputin-ai/node',
	},
	{
		name: 'elysia',
		probeMessage: 'AUTO_ELYSIA_PROBE:84',
		adapterPackage: '@rasputin-ai/elysia',
	},
	{
		name: 'decorators',
		probeMessage: 'AUTO_DECORATOR_PROBE',
		adapterPackage: '@rasputin-ai/node',
	},
	{
		name: 'standard-decorators',
		probeMessage: 'AUTO_STANDARD_DECORATOR_PROBE',
		adapterPackage: '@rasputin-ai/node',
		workspace: 'standard',
	},
	{
		name: 'linked-workspace',
		probeMessage: 'AUTO_LINKED_WORKSPACE_PROBE:126',
		adapterPackage: '@rasputin-ai/elysia',
		installation: 'linked-workspace',
	},
];

const decodeJson = async <T>(request: Request): Promise<T> => {
	const raw = new Uint8Array(await request.arrayBuffer());
	const gzipped = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
	const bytes = gzipped ? Bun.gunzipSync(raw) : raw;
	return JSON.parse(new TextDecoder().decode(bytes)) as T;
};

type NpmPackResult = { filename: string };

const runCommand = async (command: string[], cwd: string) => {
	const processHandle = Bun.spawn(command, {
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		processHandle.exited,
		new Response(processHandle.stdout).text(),
		new Response(processHandle.stderr).text(),
	]);
	if (exitCode !== 0) {
		throw new Error(`${command.join(' ')} failed (${exitCode}):\n${stdout}\n${stderr}`);
	}
	return stdout;
};

const packPackage = async (packageDirectory: string) => {
	const stdout = await runCommand(
		['npm', 'pack', '--json', '--pack-destination', packDirectory],
		packageDirectory,
	);
	const [result] = JSON.parse(stdout) as NpmPackResult[];
	if (!result?.filename) throw new Error(`npm pack returned no tarball for ${packageDirectory}`);
	return join(packDirectory, result.filename);
};

const compileAutoInstrumentationFixtures = async () => {
	const tsc = join(sdkRoot, 'node_modules/typescript/bin/tsc');
	const fixturesRoot = join(sdkRoot, 'fixtures');
	await runCommand(['bun', tsc, '-p', 'auto-instrumentation/tsconfig.build.json'], fixturesRoot);
	await runCommand(
		['bun', tsc, '-p', 'auto-instrumentation/standard/tsconfig.build.json'],
		fixturesRoot,
	);
};

const preparePublishedFixtureWorkspace = async () => {
	packDirectory = mkdtempSync(join(tmpdir(), 'rasputin-auto-packs-'));
	fixtureWorkspace = mkdtempSync(join(tmpdir(), 'rasputin-auto-fixture-'));
	const [coreTarball, nodeTarball, elysiaTarball] = await Promise.all([
		packPackage(join(sdkRoot, 'packages/core')),
		packPackage(join(sdkRoot, 'packages/node')),
		packPackage(join(sdkRoot, 'packages/elysia')),
	]);

	writeFileSync(
		join(fixtureWorkspace, 'package.json'),
		JSON.stringify({ name: 'rasputin-auto-fixture', private: true, type: 'module' }, null, 2),
	);
	writeFileSync(
		join(fixtureWorkspace, 'tsconfig.json'),
		JSON.stringify({ compilerOptions: { experimentalDecorators: true } }, null, 2),
	);
	cpSync(join(fixtureRoot, 'src'), join(fixtureWorkspace, 'src'), { recursive: true });
	cpSync(join(fixtureRoot, 'dist'), join(fixtureWorkspace, 'dist'), { recursive: true });
	cpSync(join(fixtureRoot, 'standard/src'), join(fixtureWorkspace, 'standard/src'), {
		recursive: true,
	});
	cpSync(join(fixtureRoot, 'standard/dist'), join(fixtureWorkspace, 'standard/dist'), {
		recursive: true,
	});
	writeFileSync(
		join(fixtureWorkspace, 'standard/tsconfig.json'),
		JSON.stringify({ compilerOptions: { experimentalDecorators: false } }, null, 2),
	);
	await runCommand(
		[
			'npm',
			'install',
			'--no-package-lock',
			coreTarball,
			nodeTarball,
			elysiaTarball,
			'elysia@1.4.29',
		],
		fixtureWorkspace,
	);
};

const normalizedPhysicalPath = (path: string) =>
	realpathSync(path).replaceAll('\\', '/').toLowerCase();

const prepareLinkedFixtureWorkspace = async () => {
	linkedFixtureWorkspace = mkdtempSync(join(tmpdir(), 'rasputin-auto-linked-workspace-'));
	const linkedSdkRoot = join(linkedFixtureWorkspace, 'workspace-sdk');
	// Copy the SDK instead of workspace-linking this checkout. Bun install rewrites the source
	// package's node_modules junctions to the consumer, and those links break after the temp dir dies.
	for (const packageName of ['core', 'recorder', 'instrumentation', 'node', 'elysia']) {
		const packageDirectory = join(linkedSdkRoot, packageName);
		cpSync(join(sdkRoot, 'packages', packageName), packageDirectory, {
			recursive: true,
			filter: (source) => !/(?:^|[\\/])(?:node_modules|\.turbo|\.rasputin)(?:[\\/]|$)/.test(source),
		});
		const packageJsonPath = join(packageDirectory, 'package.json');
		const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
			exports?: { '.'?: Record<string, string> | string };
		};
		if (!pkg.exports?.['.']) {
			throw new Error(`Linked SDK package ${packageName} is missing a "." export`);
		}
		if (typeof pkg.exports['.'] === 'string') {
			writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);
			continue;
		}
		// Published exports point at bundled dist, which Bun already skips. The hang came from Bun
		// loading a workspace-linked SDK's TypeScript, so the copy's bun export points at source.
		pkg.exports['.'].bun = './src/index.ts';
		writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);
	}
	writeFileSync(
		join(linkedFixtureWorkspace, 'package.json'),
		JSON.stringify(
			{
				name: 'rasputin-auto-linked-workspace',
				private: true,
				type: 'module',
				workspaces: ['workspace-sdk/*'],
				dependencies: {
					'@rasputin-ai/core': 'workspace:*',
					'@rasputin-ai/elysia': 'workspace:*',
					'@rasputin-ai/instrumentation': 'workspace:*',
					'@rasputin-ai/node': 'workspace:*',
					'@rasputin-ai/recorder': 'workspace:*',
					elysia: '1.4.29',
				},
			},
			null,
			2,
		),
	);
	cpSync(join(fixtureRoot, 'src'), join(linkedFixtureWorkspace, 'src'), { recursive: true });
	cpSync(join(fixtureRoot, 'dist'), join(linkedFixtureWorkspace, 'dist'), { recursive: true });
	await runCommand(['bun', 'install', '--no-progress'], linkedFixtureWorkspace);

	for (const packageName of ['core', 'node', 'elysia']) {
		const installed = normalizedPhysicalPath(
			join(linkedFixtureWorkspace, 'node_modules/@rasputin-ai', packageName),
		);
		const expected = normalizedPhysicalPath(join(linkedSdkRoot, packageName));
		if (installed !== expected) {
			throw new Error(
				`Expected linked @rasputin-ai/${packageName} at ${expected}, received ${installed}`,
			);
		}
	}
};

beforeAll(async () => {
	await compileAutoInstrumentationFixtures();
	await preparePublishedFixtureWorkspace();
	await prepareLinkedFixtureWorkspace();
	server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === '/ingest') {
				const body = await decodeJson<IngestBody>(request);
				received.push(body);
				return Response.json({ ok: true, received: body.events.length, results: [] });
			}
			if (url.pathname === '/deploy') {
				await request.arrayBuffer();
				return Response.json({ ok: true });
			}
			if (url.pathname === '/instrumentationManifest/preflight') {
				await request.arrayBuffer();
				return Response.json({
					status: 'success',
					payload: { outcome: 'upload', uploadToken: 'fixture-upload-token' },
				});
			}
			if (url.pathname === '/instrumentationManifest') {
				manifests.push(await decodeJson<ManifestUpload>(request));
				return Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: { status: 'unavailable', verified: 0, unresolved: [] },
					},
				});
			}
			// Drain leftover POSTs. An unread keep-alive body hangs Node fetch
			// against this Bun server, so the fixture never reaches process.exit(0).
			await request.arrayBuffer();
			if (url.pathname === '/ingest/functionMetrics') {
				return new Response(null, { status: 204 });
			}
			return new Response('not found', { status: 404 });
		},
	});
}, 120_000);

afterAll(() => {
	server?.stop();
	if (fixtureWorkspace) rmSync(fixtureWorkspace, { recursive: true, force: true });
	if (linkedFixtureWorkspace) rmSync(linkedFixtureWorkspace, { recursive: true, force: true });
	if (packDirectory) rmSync(packDirectory, { recursive: true, force: true });
});

const runScenario = async (runtime: 'node' | 'bun', scenario: Scenario): Promise<Capture> => {
	if (!server) throw new Error('Fixture ingest server did not start');
	const installationRoot =
		scenario.installation === 'linked-workspace' ? linkedFixtureWorkspace : fixtureWorkspace;
	const scenarioRoot = scenario.workspace
		? join(installationRoot, scenario.workspace)
		: installationRoot;
	const entry =
		runtime === 'node'
			? join(scenarioRoot, 'dist/node', `${scenario.name}.js`)
			: join(scenarioRoot, 'src', `${scenario.name}.ts`);
	if (!existsSync(entry)) throw new Error(`Missing auto-instrumentation fixture: ${entry}`);

	const receivedBefore = received.length;
	const manifestsBefore = manifests.length;
	const binary = runtime === 'node' ? (process.env.RASPUTIN_NODE_BINARY ?? 'node') : 'bun';
	const preloadFlag = runtime === 'node' ? '--import' : '--preload';
	const adapter = `${scenario.adapterPackage}/instrument/${runtime}`;
	const processHandle = Bun.spawn([binary, preloadFlag, adapter, entry], {
		cwd: scenarioRoot,
		env: {
			...process.env,
			RASPUTIN_API_URL: `http://127.0.0.1:${server.port}`,
			FIXTURE_REPO_ROOT: scenarioRoot,
			...(scenario.installation === 'linked-workspace' ? { RASPUTIN_DEBUG: '1' } : {}),
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});

	const killTimer = setTimeout(() => processHandle.kill('SIGKILL'), 20_000);
	let exitCode: number;
	let stdout: string;
	let stderr: string;
	try {
		[exitCode, stdout, stderr] = await Promise.all([
			processHandle.exited,
			new Response(processHandle.stdout).text(),
			new Response(processHandle.stderr).text(),
		]);
	} finally {
		clearTimeout(killTimer);
	}

	expect(exitCode, `${runtime}/${scenario.name}: ${stderr}`).toBe(0);
	const event = received
		.slice(receivedBefore)
		.flatMap((body) => body.events)
		.find((candidate) => candidate.message === scenario.probeMessage);
	if (!event?.runtime_state) {
		throw new Error(
			`${runtime}/${scenario.name}: missing runtime_state (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
		);
	}

	return { state: event.runtime_state, stdout, manifests: manifests.slice(manifestsBefore) };
};

const enterFor = (state: RuntimeState, sourcePath: string, name: string) => {
	const definition = state.functions.find(
		(candidate) => candidate.name === name && candidate.source?.packageRelativePath === sourcePath,
	);
	expect(
		definition,
		`missing ${sourcePath}:${name} definition; matching names: ${JSON.stringify(
			state.functions.filter((candidate) => candidate.name === name),
		)}`,
	).toBeDefined();
	const event = state.events.find(
		(candidate) =>
			candidate.type === 'function_enter' && candidate.functionId === definition?.functionId,
	);
	expect(
		event,
		`missing ${sourcePath}:${name} enter event; matching events: ${JSON.stringify(
			state.events.filter((candidate) => candidate.functionId === definition?.functionId),
		)}`,
	).toBeDefined();
	return event as RuntimeEvent & { callId: number; functionId: string };
};

const completionFor = (state: RuntimeState, enter: { callId: number }) => {
	const event = state.events.find(
		(candidate) =>
			candidate.callId === enter.callId &&
			(candidate.type === 'function_exit' || candidate.type === 'function_throw'),
	);
	expect(event, `missing completion for call ${enter.callId}`).toBeDefined();
	return event as RuntimeEvent;
};

const assertCompleteState = (state: RuntimeState) => {
	expect(state.version).toBe(4);
	expect(state.captureProfile).toMatchObject({
		source: 'automatic',
		functionBoundaries: 'full',
		functionValues: 'full',
		timings: 'full',
	});
	expect(state.events.length).toBeGreaterThan(0);
	expect(state.truncated).toBeUndefined();
	const sdkInternalDefinitions = state.functions.filter((definition) =>
		/^@rasputin-ai\/(?:core|node|elysia)$/.test(definition.source?.packageName ?? ''),
	);
	expect(sdkInternalDefinitions, 'SDK internals must never enter runtime state').toEqual([]);
};

const assertGeneric = (capture: Capture) => {
	const { state } = capture;
	assertCompleteState(state);
	expect(state.execution).toMatchObject({ kind: 'job', name: 'automatic-checkout' });

	const checkout = enterFor(state, 'src/generic.ts', 'checkout');
	const loadUser = enterFor(state, 'src/generic.ts', 'loadUser');
	const calculateTotal = enterFor(state, 'src/generic.ts', 'calculateTotal');
	expect(checkout.parentCallId).toBeUndefined();
	expect(loadUser).toMatchObject({ parentCallId: checkout.callId, args: ['user-1'] });
	expect(completionFor(state, loadUser)).toMatchObject({
		type: 'function_exit',
		returnValue: { id: 'user-1', plan: 'pro' },
	});
	expect(calculateTotal.parentCallId).toBe(checkout.callId);
	expect(calculateTotal.args).toEqual([{ id: 'user-1', plan: 'pro' }, 2]);
	expect(completionFor(state, calculateTotal)).toMatchObject({
		type: 'function_exit',
		returnValue: { owner: 'user-1', total: 42 },
	});
	expect(completionFor(state, checkout)).toMatchObject({
		type: 'function_throw',
		error: { name: 'Error', message: 'AUTO_GENERIC_PROBE:42' },
	});
	expect(
		state.functions.find(
			(fn) => fn.name === 'loadUser' && fn.source?.packageRelativePath === 'src/generic.ts',
		)?.params,
	).toEqual([{ kind: 'identifier', name: 'id' }]);
	expect(
		state.functions.find(
			(fn) => fn.name === 'calculateTotal' && fn.source?.packageRelativePath === 'src/generic.ts',
		)?.params,
	).toEqual([
		{ kind: 'identifier', name: 'user' },
		{ kind: 'identifier', name: 'quantity' },
	]);
};

const assertGenericManifest = (capture: Capture) => {
	const sources = capture.manifests.flatMap((upload) => upload.manifest?.sources ?? []);
	expect(sources.length).toBeGreaterThan(0);
	expect(sources.some((source) => source.packageRelativePath === 'src/generic.ts')).toBeTrue();
};

const assertElysia = (capture: Capture) => {
	const { state } = capture;
	assertCompleteState(state);
	expect(state.execution).toMatchObject({
		kind: 'http',
		request: { method: 'GET', route: '/wallets/:id', status: 500 },
	});

	const failWallet = enterFor(state, 'src/elysia.ts', 'failWallet');
	const loadWallet = enterFor(state, 'src/elysia.ts', 'loadWallet');
	const route = state.events.find(
		(event) => event.type === 'function_enter' && event.callId === failWallet.parentCallId,
	);
	expect(route?.args?.[0]).toMatchObject({ params: { id: 'wallet-1' } });
	expect(failWallet.args).toEqual(['wallet-1']);
	expect(loadWallet).toMatchObject({ parentCallId: failWallet.callId, args: ['wallet-1'] });
	expect(completionFor(state, loadWallet)).toMatchObject({
		type: 'function_exit',
		returnValue: { id: 'wallet-1', balance: 84 },
	});
	expect(completionFor(state, failWallet)).toMatchObject({
		type: 'function_throw',
		error: { name: 'Error', message: 'AUTO_ELYSIA_PROBE:84' },
	});
	expect(
		state.functions.find(
			(fn) => fn.name === 'failWallet' && fn.source?.packageRelativePath === 'src/elysia.ts',
		)?.params,
	).toEqual([{ kind: 'identifier', name: 'id' }]);
};

const assertDecorators = (capture: Capture) => {
	const { state, stdout } = capture;
	assertCompleteState(state);
	expect(state.execution).toMatchObject({
		kind: 'custom',
		name: 'decorator-compatibility',
	});
	expect(stdout).toContain(
		'RASPUTIN_DECORATOR_RESULT:{"sum":15,"replacement":12,"forwardingDecoratorCalls":1,"originalMethodCalls":1}',
	);

	const probe = enterFor(state, 'src/decorators.ts', 'verifyDecorators');
	const forwarded = enterFor(state, 'src/decorators.ts', 'forwarded');
	const add = enterFor(state, 'src/decorators.ts', 'add');
	const replacement = enterFor(state, 'src/decorators.ts', 'replacement');
	expect(forwarded.parentCallId).toBe(probe.callId);
	expect(add).toMatchObject({ parentCallId: forwarded.callId, args: [2, 3] });
	expect(completionFor(state, add)).toMatchObject({ type: 'function_exit', returnValue: 15 });
	expect(completionFor(state, forwarded)).toMatchObject({
		type: 'function_exit',
		returnValue: { __rasputin_type: 'Promise' },
	});
	expect(replacement).toMatchObject({ parentCallId: probe.callId, args: [4] });
	expect(completionFor(state, replacement)).toMatchObject({
		type: 'function_exit',
		returnValue: 12,
	});
	expect(completionFor(state, probe)).toMatchObject({
		type: 'function_throw',
		error: { name: 'Error', message: 'AUTO_DECORATOR_PROBE' },
	});
};

const assertStandardDecorators = (capture: Capture) => {
	const { state, stdout } = capture;
	assertCompleteState(state);
	expect(state.execution).toMatchObject({
		kind: 'custom',
		name: 'standard-decorator-compatibility',
	});
	expect(stdout).toContain(
		'RASPUTIN_STANDARD_DECORATOR_RESULT:{"sum":25,"replacement":16,"initializerCalls":1,"forwardingDecoratorCalls":1,"originalMethodCalls":1}',
	);

	const sourcePath = 'standard/src/standard-decorators.ts';
	const probe = enterFor(state, sourcePath, 'verifyStandardDecorators');
	const initialize = enterFor(state, sourcePath, 'initialize');
	const forwarded = enterFor(state, sourcePath, 'forwarded');
	const add = enterFor(state, sourcePath, 'add');
	const replacement = enterFor(state, sourcePath, 'replacement');
	expect(initialize.parentCallId).toBe(probe.callId);
	expect(completionFor(state, initialize)).toMatchObject({ type: 'function_exit' });
	expect(forwarded.parentCallId).toBe(probe.callId);
	expect(add).toMatchObject({ parentCallId: forwarded.callId, args: [2, 3] });
	expect(completionFor(state, add)).toMatchObject({ type: 'function_exit', returnValue: 25 });
	expect(completionFor(state, forwarded)).toMatchObject({
		type: 'function_exit',
		returnValue: { __rasputin_type: 'Promise' },
	});
	expect(replacement).toMatchObject({ parentCallId: probe.callId, args: [4] });
	expect(completionFor(state, replacement)).toMatchObject({
		type: 'function_exit',
		returnValue: 16,
	});
	expect(completionFor(state, probe)).toMatchObject({
		type: 'function_throw',
		error: { name: 'Error', message: 'AUTO_STANDARD_DECORATOR_PROBE' },
	});
};

const assertLinkedWorkspace = (capture: Capture) => {
	const { state, stdout } = capture;
	assertCompleteState(state);
	expect(stdout).toContain('RASPUTIN_LINKED_WORKSPACE_STARTUP_COMPLETE');
	expect(stdout).toMatch(
		/\[rasputin\] instrumented .*(?:src[\\/]linked-workspace\.ts|dist[\\/]node[\\/]linked-workspace\.js)/i,
	);
	expect(stdout).not.toMatch(
		/\[rasputin\] instrumented .*(?:workspace-sdk)[\\/](?:core|node|elysia|instrumentation|recorder)[\\/]/i,
	);
	expect(state.execution).toMatchObject({
		kind: 'http',
		request: { method: 'GET', route: '/linked/:id', status: 500 },
	});

	const failRequest = enterFor(state, 'src/linked-workspace.ts', 'failLinkedRequest');
	const loadValue = enterFor(state, 'src/linked-workspace.ts', 'loadLinkedValue');
	const route = state.events.find(
		(event) => event.type === 'function_enter' && event.callId === failRequest.parentCallId,
	);
	expect(route?.args?.[0]).toMatchObject({ params: { id: 'value-1' } });
	expect(loadValue).toMatchObject({ parentCallId: failRequest.callId, args: ['value-1'] });
	expect(completionFor(state, loadValue)).toMatchObject({
		type: 'function_exit',
		returnValue: { id: 'value-1', amount: 126 },
	});
	expect(completionFor(state, failRequest)).toMatchObject({
		type: 'function_throw',
		error: { name: 'Error', message: 'AUTO_LINKED_WORKSPACE_PROBE:126' },
	});
};

const parityProjection = (state: RuntimeState) => ({
	execution: state.execution,
	events: state.events.map((event) => ({
		type: event.type,
		functionId: event.functionId,
		callId: event.callId,
		parentCallId: event.parentCallId,
		args: event.args,
		returnValue: event.returnValue,
		error: event.error ? { name: event.error.name, message: event.error.message } : undefined,
	})),
});

describe('automatic recorder compatibility', () => {
	for (const scenario of scenarios) {
		test(`${scenario.name}: Node and Bun preserve behavior and runtime-state parity`, async () => {
			const node = await runScenario('node', scenario);
			const bun = await runScenario('bun', scenario);

			if (scenario.name === 'generic') {
				assertGeneric(node);
				assertGeneric(bun);
				assertGenericManifest(node);
				assertGenericManifest(bun);
			} else if (scenario.name === 'elysia') {
				assertElysia(node);
				assertElysia(bun);
			} else if (scenario.name === 'decorators') {
				assertDecorators(node);
				assertDecorators(bun);
			} else if (scenario.name === 'standard-decorators') {
				assertStandardDecorators(node);
				assertStandardDecorators(bun);
			} else {
				assertLinkedWorkspace(node);
				assertLinkedWorkspace(bun);
			}

			expect(parityProjection(bun.state)).toEqual(parityProjection(node.state));
		}, 60_000);
	}
});
