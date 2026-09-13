import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import {
	coverageForModule,
	instrumentBrowserSource,
	instrumentProvenanceSource,
} from '@rasputin-ai/instrumentation';
import { getBrowserErrorState, registerBrowserIdentities } from '../src/browser-runtime.ts';
import { expectFunction, expectPromise, probePath, startRuntime, withClick } from './helpers.ts';

const RECIPIENT = {
	id: 'rec_1',
	name: 'Pierre Mingels',
	wallet_address: '0x000000...',
	country: 'Hungary',
};
const envelope = { payload: RECIPIENT };
const otherEnvelope = { payload: { id: 'rec_2', name: 'Ada' } };

const jsonResponse = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'content-type': 'application/json' },
	});

const badJsonResponse = () =>
	new Response('not-json', {
		status: 200,
		headers: { 'content-type': 'application/json' },
	});

const withFetch = async <T>(body: unknown, run: () => Promise<T>): Promise<T> => {
	const previous = Reflect.get(globalThis, 'fetch');
	Reflect.set(globalThis, 'fetch', async () => jsonResponse(body));
	try {
		return await run();
	} finally {
		if (previous === undefined) Reflect.deleteProperty(globalThis, 'fetch');
		else Reflect.set(globalThis, 'fetch', previous);
	}
};

const throwAfter = async (run: () => unknown) => {
	try {
		await withClick(() => run());
	} catch (error) {
		return error;
	}
	throw new Error('expected throw');
};

const explodedArg = (thrown: unknown) => {
	const snapshot = getBrowserErrorState(thrown);
	const functionName = (functionId: string) =>
		snapshot?.functions.find((fn) => fn.functionId === functionId)?.name;
	const enter = snapshot?.events.find(
		(event) => event.type === 'function_enter' && functionName(event.functionId) === 'explode',
	);
	return enter && enter.type === 'function_enter' ? enter.args?.[0] : undefined;
};

const recipientFrom = (value: unknown) => {
	if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'struct') {
		return undefined;
	}
	if (!('entries' in value) || !Array.isArray(value.entries)) return undefined;
	for (const entry of value.entries) {
		if (!entry || typeof entry !== 'object' || !('key' in entry) || entry.key !== 'recipient') {
			continue;
		}
		if (!('value' in entry)) continue;
		return entry.value;
	}
	return undefined;
};

const expectExpandableRecipient = (thrown: unknown) => {
	expect(recipientFrom(explodedArg(thrown))).toMatchObject({
		kind: 'struct',
		entries: expect.arrayContaining([{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } }]),
	});
};

const expectOpaqueRecipient = (thrown: unknown) => {
	expect(recipientFrom(explodedArg(thrown))).toMatchObject({
		kind: 'opaque',
		jsType: 'object',
	});
};

const layeredClient = `
async function readJson(response) {
  return response.json();
}
async function readEnvelope(response) {
  if (!response.ok) throw new Error('http ' + response.status);
  return readJson(response);
}
async function send(url, init) {
  const response = await fetch(url, init);
  return readEnvelope(response);
}
async function createRecipient(input) {
  return send('/recipients', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}
`;

const appSubmit = `
function explode(value) { throw new Error('blocked'); }
async function submit() {
  const data = await createRecipient({ name: 'Ada' });
  explode({ recipient: data.payload, success: true });
}
`;

const twoLayerClient = `
async function decode(r) {
  return r.json();
}
async function client(r) {
  return decode(r);
}
`;

const appFromClient = `
function explode(value) { throw new Error('blocked'); }
async function submit(response) {
  const data = await client(response);
  explode({ recipient: data.payload, success: true });
}
`;

const countToken = (code: string, token: string) => {
	let count = 0;
	let from = 0;
	while (true) {
		const at = code.indexOf(token, from);
		if (at === -1) return count;
		count += 1;
		from = at + token.length;
	}
};

const loadSplit = (
	depSource: string,
	depPath: string,
	appSource: string,
	appPath: string,
	mode: 'full' | 'provenance' | 'none',
	expression = 'submit',
) => {
	if (mode === 'full') {
		const combined = instrumentBrowserSource(`${depSource}\n${appSource}`, probePath(appPath));
		expect(combined.verificationFailed).toBeUndefined();
		if (combined.identities.length > 0) registerBrowserIdentities(combined.identities);
		return expectFunction(new Function(`${combined.code}; return (${expression});`)());
	}
	const dep =
		mode === 'provenance'
			? instrumentProvenanceSource(depSource, probePath(depPath))
			: { code: depSource, verificationFailed: undefined };
	const app = instrumentBrowserSource(appSource, probePath(appPath));
	if ('verificationFailed' in dep) expect(dep.verificationFailed).toBeUndefined();
	expect(app.verificationFailed).toBeUndefined();
	if (app.identities.length > 0) registerBrowserIdentities(app.identities);
	return expectFunction(new Function(`${dep.code}; ${app.code}; return (${expression});`)());
};

describe('module coverage routing', () => {
	test('dependencies are none unless provenanceDependencies is on', () => {
		expect(coverageForModule('src/app.ts')).toBe('full');
		expect(coverageForModule('node_modules/eden/index.js')).toBe('none');
		expect(coverageForModule('node_modules/eden/index.js', { provenanceDependencies: true })).toBe(
			'provenance',
		);
		expect(
			coverageForModule('node_modules/.vite/deps/eden.js', { provenanceDependencies: true }),
		).toBe('provenance');
		expect(
			coverageForModule('packages/api-client/src/index.ts', { provenanceDependencies: true }),
		).toBe('full');
		expect(
			coverageForModule('node_modules/eden/index.js', {
				provenanceDependencies: true,
				skipPaths: ['/eden/'],
			}),
		).toBe('none');
		expect(coverageForModule('node_modules/@rasputin-ai/browser/dist/index.js')).toBe('none');
		expect(coverageForModule('node_modules/eden/index.js', { dependencyCoverage: 'full' })).toBe(
			'full',
		);
		expect(coverageForModule('node_modules/eden/index.js', { dependencyCoverage: 'none' })).toBe(
			'none',
		);
	});
});

describe('provenance-only vs full vs uncovered dependencies', () => {
	test('two-layer return response.json() is expandable under full and provenance-only', async () => {
		startRuntime();
		const full = loadSplit(
			twoLayerClient,
			'node_modules/two-layer/full.js',
			appFromClient,
			'app-two-layer-full.js',
			'full',
		);
		expectExpandableRecipient(await throwAfter(() => full(jsonResponse(envelope))));
		startRuntime();
		const provenance = loadSplit(
			twoLayerClient,
			'node_modules/two-layer/prov.js',
			appFromClient,
			'app-two-layer-prov.js',
			'provenance',
		);
		expectExpandableRecipient(await throwAfter(() => provenance(jsonResponse(envelope))));
		startRuntime();
		const uncovered = loadSplit(
			twoLayerClient,
			'node_modules/two-layer/none.js',
			appFromClient,
			'app-two-layer-none.js',
			'none',
		);
		expectOpaqueRecipient(await throwAfter(() => uncovered(jsonResponse(envelope))));
	});

	test('a 4-layer client and return await both stay expandable', async () => {
		startRuntime();
		const layered = loadSplit(
			layeredClient,
			'node_modules/fake-client/index.js',
			appSubmit,
			'app-layered.js',
			'provenance',
		);
		expectExpandableRecipient(await withFetch(envelope, () => throwAfter(() => layered())));
		startRuntime();
		const awaited = loadSplit(
			`
async function decode(r) {
  return await r.json();
}
async function createRecipient() {
  const response = await fetch('/recipients');
  return decode(response);
}
`,
			'node_modules/await-json/index.js',
			appSubmit,
			'app-await-json.js',
			'provenance',
		);
		expectExpandableRecipient(await withFetch(envelope, () => throwAfter(() => awaited())));
	});

	test('lazy chunk and workspace re-export stay expandable when covered', async () => {
		startRuntime();
		const chunk = instrumentProvenanceSource(
			`
async function loadRecipient() {
  const response = await fetch('/recipients');
  return response.json();
}
`,
			probePath('lazy/recipient-chunk.js'),
		);
		expect(chunk.verificationFailed).toBeUndefined();
		const app = instrumentBrowserSource(
			`
function explode(value) { throw new Error('blocked'); }
async function submit(loadRecipient) {
  const data = await loadRecipient();
  explode({ recipient: data.payload, success: true });
}
`,
			probePath('app-lazy.js'),
		);
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const loaded = new Function(`${chunk.code}; ${app.code}; return { loadRecipient, submit };`)();
		if (!loaded || typeof loaded !== 'object') throw new Error('missing lazy api');
		const thrown = await withFetch(envelope, () =>
			throwAfter(() =>
				expectFunction(Reflect.get(loaded, 'submit'))(Reflect.get(loaded, 'loadRecipient')),
			),
		);
		expectExpandableRecipient(thrown);
		startRuntime();
		const workspace = instrumentProvenanceSource(
			twoLayerClient,
			probePath('packages/api-client/src/client.js'),
		);
		const reexportApp = instrumentBrowserSource(appFromClient, probePath('app-workspace.js'));
		if (reexportApp.identities.length > 0) registerBrowserIdentities(reexportApp.identities);
		const workspaceSubmit = expectFunction(
			new Function(`${workspace.code}; ${reexportApp.code}; return submit;`)(),
		);
		expectExpandableRecipient(await throwAfter(() => workspaceSubmit(jsonResponse(envelope))));
	});

	test('externalized or skipped dependencies fail closed', async () => {
		startRuntime();
		const skipped = loadSplit(
			twoLayerClient,
			'node_modules/external-client/index.js',
			appFromClient,
			'app-external.js',
			'none',
		);
		expectOpaqueRecipient(await throwAfter(() => skipped(jsonResponse(envelope))));
	});

	test('transform, Proxy, custom json, and concurrent isolation', async () => {
		startRuntime();
		const transformed = loadSplit(
			`
async function client(r) {
  const data = await r.json();
  return { payload: globalThis.__unknown };
}
`,
			'node_modules/transform-client/index.js',
			appFromClient,
			'app-transform.js',
			'provenance',
		);
		Reflect.set(globalThis, '__unknown', { id: 'rec_1', name: 'Pierre Mingels' });
		try {
			expectOpaqueRecipient(await throwAfter(() => transformed(jsonResponse(envelope))));
		} finally {
			Reflect.deleteProperty(globalThis, '__unknown');
		}

		const proxied = loadSplit(
			`
async function client(r) {
  const data = await r.json();
  return new Proxy(data, globalThis.__handler);
}
`,
			'node_modules/proxy-client/index.js',
			`
function explode(value) { throw new Error('blocked'); }
async function submit(response) {
  const data = await client(response);
  explode({ recipient: data, success: true });
}
`,
			'app-proxy.js',
			'provenance',
		);
		Reflect.set(globalThis, '__handler', {});
		try {
			expectOpaqueRecipient(await throwAfter(() => proxied(jsonResponse(envelope))));
		} finally {
			Reflect.deleteProperty(globalThis, '__handler');
		}

		const custom = loadSplit(
			`
async function client(custom) {
  return custom.json();
}
`,
			'node_modules/custom-json/index.js',
			appFromClient,
			'app-custom.js',
			'provenance',
		);
		expectOpaqueRecipient(await throwAfter(() => custom({ json: async () => envelope })));

		const concurrent = loadSplit(
			`
async function decode(response) {
  return response.json();
}
`,
			'node_modules/concurrent/index.js',
			`
function explode(value) { throw new Error('blocked'); }
async function submit(left, right) {
  const first = decode(left);
  const second = decode(right);
  const a = await first;
  const b = await second;
  explode({ recipient: a.payload, other: b.payload, success: true });
}
`,
			'app-concurrent.js',
			'provenance',
		);
		const thrown = await throwAfter(() =>
			concurrent(jsonResponse(envelope), jsonResponse(otherEnvelope)),
		);
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{
					key: 'recipient',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
						]),
					},
				},
				{
					key: 'other',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'id', value: { kind: 'primitive', value: 'rec_2' } },
						]),
					},
				},
			]),
		});
	});

	test('rejected JSON keeps the same error identity as plain code', async () => {
		startRuntime();
		const source = `
async function wrap(response) {
  return response.json();
}
`;
		const plain = expectFunction(new Function(`${source}; return wrap;`)());
		const provenance = instrumentProvenanceSource(
			source,
			probePath('node_modules/reject/index.js'),
		);
		expect(provenance.verificationFailed).toBeUndefined();
		const instrumented = expectFunction(new Function(`${provenance.code}; return wrap;`)());
		const plainError = await expectPromise(plain(badJsonResponse())).then(
			() => undefined,
			(error: unknown) => error,
		);
		const instrumentedError = await expectPromise(instrumented(badJsonResponse())).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(instrumentedError).toBeInstanceOf(SyntaxError);
		expect(plainError).toBeInstanceOf(SyntaxError);
		expect(instrumentedError instanceof Error ? instrumentedError.message : '').toBe(
			plainError instanceof Error ? plainError.message : 'missing',
		);
	});

	test('Promise identity, this, and evaluation order match plain code', async () => {
		startRuntime();
		const source = `
async function wrap(response) {
  const inner = response.json();
  globalThis.__seenInner = inner;
  return inner;
}
function withThis() {
  return this.ok;
}
`;
		const plain = new Function(`${source}; return { wrap, withThis };`)();
		const provenance = instrumentProvenanceSource(source, probePath('node_modules/ident/index.js'));
		expect(provenance.verificationFailed).toBeUndefined();
		const instrumented = new Function(`${provenance.code}; return { wrap, withThis };`)();
		if (!plain || typeof plain !== 'object') throw new Error('missing plain');
		if (!instrumented || typeof instrumented !== 'object') throw new Error('missing instrumented');
		const order: string[] = [];
		const plainOuter = expectFunction(Reflect.get(plain, 'wrap'))(jsonResponse(envelope));
		const seenPlain = Reflect.get(globalThis, '__seenInner');
		const instrumentedOuter = expectFunction(Reflect.get(instrumented, 'wrap'))(
			jsonResponse(envelope),
		);
		const seenInstrumented = Reflect.get(globalThis, '__seenInner');
		expect(plainOuter).not.toBe(seenPlain);
		expect(instrumentedOuter).not.toBe(seenInstrumented);
		expect(plainOuter).toBeInstanceOf(Promise);
		expect(instrumentedOuter).toBeInstanceOf(Promise);
		void Promise.resolve().then(() => order.push('microtask'));
		void expectPromise(instrumentedOuter).then(() => order.push('json'));
		await Promise.all([expectPromise(plainOuter), expectPromise(instrumentedOuter)]);
		expect(order[0]).toBe('microtask');
		const host = { ok: 7 };
		expect(expectFunction(Reflect.get(instrumented, 'withThis')).call(host)).toBe(7);
		expect(expectFunction(Reflect.get(plain, 'withThis')).call(host)).toBe(7);
		Reflect.deleteProperty(globalThis, '__seenInner');
		const then = Promise.prototype.then;
		const json = Reflect.get(Response.prototype, 'json');
		expect(provenance.code).not.toContain('.then(');
		expect(provenance.code).not.toContain('.enter(');
		expect(Promise.prototype.then).toBe(then);
		expect(Reflect.get(Response.prototype, 'json')).toBe(json);
	});

	test('does not record enter/exit events from dependency helpers', async () => {
		startRuntime();
		const submit = loadSplit(
			twoLayerClient,
			'node_modules/quiet/index.js',
			appFromClient,
			'app-quiet.js',
			'provenance',
		);
		const thrown = await throwAfter(() => submit(jsonResponse(envelope)));
		const snapshot = getBrowserErrorState(thrown);
		const names = (snapshot?.functions ?? []).map((fn) => fn.name);
		expect(names).toContain('submit');
		expect(names).toContain('explode');
		expect(names).not.toContain('decode');
		expect(names).not.toContain('client');
	});
});

describe('provenance-only emit cost', () => {
	test('is much smaller than full tracing', () => {
		const full = instrumentBrowserSource(layeredClient, probePath('cost-full-client.js'));
		const provenance = instrumentProvenanceSource(
			layeredClient,
			probePath('node_modules/cost-prov.js'),
		);
		expect(full.verificationFailed).toBeUndefined();
		expect(provenance.verificationFailed).toBeUndefined();
		const report = {
			sourceBytes: layeredClient.length,
			sourceGzip: gzipSync(Buffer.from(layeredClient)).byteLength,
			fullBytes: full.code.length,
			fullGzip: gzipSync(Buffer.from(full.code)).byteLength,
			provenanceBytes: provenance.code.length,
			provenanceGzip: gzipSync(Buffer.from(provenance.code)).byteLength,
			provenanceP: countToken(provenance.code, '__rasputinP('),
			provenanceA: countToken(provenance.code, '__rasputinA('),
			provenanceN: countToken(provenance.code, '__rasputinN('),
			fullP: countToken(full.code, '__rasputinP('),
			fullEnter: countToken(full.code, '.enter('),
			provenanceEnter: countToken(provenance.code, '.enter('),
			functionWraps: provenance.functionWraps,
			callWraps: provenance.callWraps,
			awaitWraps: provenance.awaitWraps,
			skippedComplexCall: provenance.provenanceSkippedComplexCall,
		};
		console.log(JSON.stringify(report));
		expect(provenance.code.length).toBeLessThan(full.code.length);
		expect(countToken(provenance.code, '.enter(')).toBe(0);
		expect(gzipSync(Buffer.from(provenance.code)).byteLength).toBeLessThan(
			gzipSync(Buffer.from(full.code)).byteLength,
		);
	});

	test('measures build time and runtime against full tracing', async () => {
		startRuntime();
		const iterations = 80;
		const buildStarted = Bun.nanoseconds();
		for (let index = 0; index < iterations; index += 1) {
			instrumentBrowserSource(layeredClient, probePath(`build-full-${index}.js`));
		}
		const fullBuildNs = (Bun.nanoseconds() - buildStarted) / iterations;
		const provStarted = Bun.nanoseconds();
		for (let index = 0; index < iterations; index += 1) {
			instrumentProvenanceSource(layeredClient, probePath(`build-prov-${index}.js`));
		}
		const provenanceBuildNs = (Bun.nanoseconds() - provStarted) / iterations;
		const full = instrumentBrowserSource(layeredClient + appSubmit, probePath('runtime-full.js'));
		const provenance = instrumentProvenanceSource(
			layeredClient,
			probePath('node_modules/runtime-prov.js'),
		);
		const app = instrumentBrowserSource(appSubmit, probePath('runtime-app.js'));
		if (full.identities.length > 0) registerBrowserIdentities(full.identities);
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const fullSubmit = expectFunction(new Function(`${full.code}; return submit;`)());
		const provenanceSubmit = expectFunction(
			new Function(`${provenance.code}; ${app.code}; return submit;`)(),
		);
		const before = process.memoryUsage().heapUsed;
		const fullRunStarted = performance.now();
		await withFetch(envelope, () => throwAfter(() => fullSubmit()));
		const fullRunMs = performance.now() - fullRunStarted;
		startRuntime();
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const provRunStarted = performance.now();
		await withFetch(envelope, () => throwAfter(() => provenanceSubmit()));
		const provenanceRunMs = performance.now() - provRunStarted;
		const after = process.memoryUsage().heapUsed;
		const report = {
			fullBuildNs,
			provenanceBuildNs,
			fullRunMs,
			provenanceRunMs,
			heapDelta: after - before,
		};
		console.log(JSON.stringify(report));
		expect(provenanceBuildNs).toBeGreaterThan(0);
		expect(fullBuildNs).toBeGreaterThan(0);
		expect(provenanceRunMs).toBeGreaterThan(0);
	});
});

describe('svelte rune call sites', () => {
	test('adopt wrapping leaves $state / $derived / $effect as the call itself', () => {
		const source = `
export function box(initialValue) {
  let current = $state(initialValue);
  return current;
}
function createDerivedMode() {
  const current = $derived.by(() => box(1));
  $effect(() => { current });
  $effect.pre(() => { current });
  $effect.root(() => { current });
  return current;
}
`;
		const instrumented = instrumentProvenanceSource(
			source,
			probePath('node_modules/runes/box.svelte.js'),
		);
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(instrumented.code).toMatch(/let current = \$state\(initialValue\)/);
		expect(instrumented.code).toMatch(/const current = \$derived\.by\(/);
		expect(instrumented.code).toMatch(/^\s*\$effect\(\(\) =>/m);
		expect(instrumented.code).toMatch(/\$effect\.pre\(/);
		expect(instrumented.code).toMatch(/\$effect\.root\(/);
		expect(instrumented.code).not.toMatch(/__rasputinP\(\$state\(/);
		expect(instrumented.code).not.toMatch(/__rasputinP\(\$derived/);
		expect(instrumented.code).not.toMatch(/__rasputinP\(\$effect/);
	});
});

describe('unbound object methods', () => {
	test('extracted jsonParser does not read this when this is undefined', () => {
		const source = `
function parseJSON(text, options) {
  return JSON.parse(text);
}
function createClient() {
  return {
    jsonParser(text) {
      if (!text) return null;
      return parseJSON(text, { strict: false });
    }
  };
}
`;
		const instrumented = instrumentProvenanceSource(
			source,
			probePath('node_modules/better-auth/dist/client/config.js'),
		);
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(instrumented.code).not.toContain('this?.jsonParser');
		expect(instrumented.code).not.toMatch(/__rasputinN\(this\.jsonParser\)/);
		startRuntime();
		const createClient = expectFunction(
			new Function(`${instrumented.code}; return createClient;`)(),
		);
		const client = createClient();
		if (!client || typeof client !== 'object' || !('jsonParser' in client)) {
			throw new Error('expected client.jsonParser');
		}
		const parser = Reflect.get(client, 'jsonParser');
		const parsed = expectFunction(parser)('{"id":"rec_1"}');
		expect(parsed).toEqual({ id: 'rec_1' });
	});
});
