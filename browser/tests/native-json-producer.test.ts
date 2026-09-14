import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource, instrumentJsonProducers } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState, registerBrowserIdentities } from '../src/browser-runtime.ts';
import { captureValue, isVerifiedOrdinary } from '../src/captured-value.ts';
import {
	expectFunction,
	expectPromise,
	loadPlainAndBrowserInstrumented,
	probePath,
	startRuntime,
	withClick,
} from './helpers.ts';
import { createHostileObject } from './hostile.ts';

const RECIPIENT = {
	id: 'rec_1',
	name: 'Pierre Mingels',
	wallet_address: '0x000000...',
	country: 'Hungary',
};

const envelope = { payload: RECIPIENT };

const structEntries = (value: unknown): Record<string, unknown> | undefined => {
	if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'struct') {
		return undefined;
	}
	if (!('entries' in value) || !Array.isArray(value.entries)) return undefined;
	const entries: Record<string, unknown> = {};
	for (const entry of value.entries) {
		if (!entry || typeof entry !== 'object' || !('key' in entry) || !('value' in entry)) continue;
		if (typeof entry.key !== 'string') continue;
		entries[entry.key] = entry.value;
	}
	return entries;
};

const jsonResponse = (body: unknown = envelope) =>
	new Response(JSON.stringify(body), {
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

const loadSubmit = (source: string, fileName: string, expression = 'submit') => {
	const instrumented = instrumentBrowserSource(source, probePath(fileName));
	expect(instrumented.verificationFailed).toBeUndefined();
	if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
	return expectFunction(new Function(`${instrumented.code}; return (${expression});`)());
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

const recipientSource = (decode: string) => `
function explode(value) { throw new Error('blocked'); }
async function load() {
  ${decode}
  return data;
}
async function submit() {
  const data = await load();
  explode({ recipient: data.payload, success: true });
}
`;

describe('native Response.json recognition', () => {
	test('await response.json() tags the decoded graph', async () => {
		startRuntime();
		const submit = loadSubmit(
			recipientSource(`
  const response = await fetch('/recipients');
  const data = await response.json();
`),
			'json-await-response.js',
		);
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'success', value: { kind: 'primitive', value: true } },
				{
					key: 'recipient',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
							{ key: 'name', value: { kind: 'primitive', value: 'Pierre Mingels' } },
							{ key: 'wallet_address', value: { kind: 'primitive', value: '0x000000...' } },
						]),
					},
				},
			]),
		});
	});

	test('fetch().then(r => r.json()) stays opaque without an extra then', async () => {
		startRuntime();
		const submit = loadSubmit(
			recipientSource(`
  const data = await fetch('/recipients').then((r) => r.json());
`),
			'json-then-chain.js',
		);
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'success', value: { kind: 'primitive', value: true } },
				{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
			]),
		});
	});

	test('a custom .json() method is not trusted', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function submit(custom) {
  const data = await custom.json();
  explode({ recipient: data.payload, success: true });
}
`,
			'json-custom-method.js',
		);
		const thrown = await throwAfter(() =>
			submit({
				json: async () => envelope,
			}),
		);
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
			]),
		});
	});

	test('monkeypatched Response.prototype.json is not treated as native', async () => {
		startRuntime();
		const proto = Reflect.get(Response, 'prototype');
		const original = Reflect.get(proto, 'json');
		Reflect.set(proto, 'json', async function patchedJson() {
			return envelope;
		});
		try {
			const submit = loadSubmit(
				recipientSource(`
  const response = await fetch('/recipients');
  const data = await response.json();
`),
				'json-monkeypatch.js',
			);
			const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
			expect(explodedArg(thrown)).toMatchObject({
				kind: 'struct',
				entries: expect.arrayContaining([
					{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
				]),
			});
		} finally {
			Reflect.set(proto, 'json', original);
		}
	});

	test('a saved native method invoked with call stays opaque', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function submit(decode) {
  const response = await fetch('/recipients');
  const data = await decode.call(response);
  explode({ recipient: data.payload, success: true });
}
`,
			'json-aliased-call.js',
		);
		const thrown = await withFetch(envelope, () =>
			throwAfter(() => submit(Response.prototype.json)),
		);
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
			]),
		});
	});
});

describe('native JSON.parse recognition', () => {
	test('JSON.parse without a reviver tags the graph', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function submit(text) {
  const data = JSON.parse(text);
  explode({ recipient: data.payload, success: true });
}
`,
			'json-parse.js',
		);
		const thrown = await throwAfter(() => submit(JSON.stringify(envelope)));
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{
					key: 'recipient',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'name', value: { kind: 'primitive', value: 'Pierre Mingels' } },
						]),
					},
				},
			]),
		});
	});

	test('JSON.parse with a reviver is not trusted', async () => {
		startRuntime();
		const { proxy, counts } = createHostileObject();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function submit(text, reviver) {
  const data = JSON.parse(text, reviver);
  explode({ recipient: data.payload, success: true });
}
`,
			'json-parse-reviver.js',
		);
		const thrown = await throwAfter(() =>
			submit(JSON.stringify(envelope), (_key: string, value: unknown) =>
				value && typeof value === 'object' && value !== null && 'id' in value ? proxy : value,
			),
		);
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
			]),
		});
		expect(counts.get).toBe(0);
		expect(counts.ownKeys).toBe(0);
	});
});

describe('bundled-dependency producer-only transform', () => {
	test('a fetch client that awaits response.json() becomes expandable without tracing', async () => {
		startRuntime();
		const client = instrumentJsonProducers(
			`
async function post(url) {
  const response = await fetch(url);
  const data = await response.json();
  return { data, error: null };
}
`,
			probePath('node_modules/fake-client/index.js'),
		);
		expect(client.verificationFailed).toBeUndefined();
		expect(client.code).toContain('__rasputinM');
		expect(client.code).not.toContain('.enter(');
		const app = instrumentBrowserSource(
			`
function explode(value) { throw new Error('blocked'); }
async function submit(post) {
  const { data } = await post('/recipients');
  explode({ recipient: data.payload, success: true });
}
`,
			probePath('json-app-client.js'),
		);
		expect(app.verificationFailed).toBeUndefined();
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const loaded = new Function(`${client.code}; ${app.code}; return { post, submit };`)();
		if (!loaded || typeof loaded !== 'object') throw new Error('missing client api');
		const submit = expectFunction(Reflect.get(loaded, 'submit'));
		const post = expectFunction(Reflect.get(loaded, 'post'));
		const thrown = await withFetch(envelope, () => throwAfter(() => submit(post)));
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
			]),
		});
	});

	test('a client that returns response.json() without awaiting it stays opaque', async () => {
		startRuntime();
		const client = instrumentJsonProducers(
			`
async function post(url) {
  const response = await fetch(url);
  return response.json();
}
`,
			probePath('node_modules/fake-client/return-json.js'),
		);
		expect(client.verificationFailed).toBeUndefined();
		const app = instrumentBrowserSource(
			`
function explode(value) { throw new Error('blocked'); }
async function submit(post) {
  const data = await post('/recipients');
  explode({ recipient: data.payload, success: true });
}
`,
			probePath('json-app-return.js'),
		);
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const loaded = new Function(`${client.code}; ${app.code}; return { post, submit };`)();
		if (!loaded || typeof loaded !== 'object') throw new Error('missing client api');
		const submit = expectFunction(Reflect.get(loaded, 'submit'));
		const post = expectFunction(Reflect.get(loaded, 'post'));
		const thrown = await withFetch(envelope, () => throwAfter(() => submit(post)));
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
			]),
		});
	});

	test('a lazy chunk that awaits response.json() is expandable after import', async () => {
		startRuntime();
		const chunk = instrumentJsonProducers(
			`
async function loadRecipient() {
  const response = await fetch('/recipients');
  return await response.json();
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
			probePath('json-lazy-app.js'),
		);
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const loaded = new Function(`${chunk.code}; ${app.code}; return { loadRecipient, submit };`)();
		if (!loaded || typeof loaded !== 'object') throw new Error('missing lazy api');
		const submit = expectFunction(Reflect.get(loaded, 'submit'));
		const loadRecipient = expectFunction(Reflect.get(loaded, 'loadRecipient'));
		const thrown = await withFetch(envelope, () => throwAfter(() => submit(loadRecipient)));
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{
					key: 'recipient',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'wallet_address', value: { kind: 'primitive', value: '0x000000...' } },
						]),
					},
				},
			]),
		});
	});
});

describe('adopt callee fail-closed provenance', () => {
	test('simple client.post that awaits JSON stays expandable', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
const client = {
  async post(url) {
    const response = await fetch(url);
    return await response.json();
  }
};
async function submit() {
  const data = await client.post('/recipients');
  explode({ recipient: data.payload, success: true });
}
`,
			'json-simple-client-post.js',
		);
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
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
			]),
		});
	});

	test('getClient().post is not adopted and a returned JSON promise stays opaque', async () => {
		startRuntime();
		const instrumented = instrumentBrowserSource(
			`
function explode(value) { throw new Error('blocked'); }
const client = {
  async post(url) {
    const response = await fetch(url);
    return response.json();
  }
};
function getClient() { return client; }
async function submit() {
  const data = await getClient().post('/recipients');
  explode({ recipient: data.payload, success: true });
}
`,
			probePath('json-complex-client-post.js'),
		);
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(instrumented.code).toContain('getClient().post(');
		expect(instrumented.code).not.toMatch(/__rasputinP\(getClient\(\)\.post/);
		if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
		const submit = expectFunction(new Function(`${instrumented.code}; return submit;`)());
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		expect(explodedArg(thrown)).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
			]),
		});
	});
});

describe('json producer safety and semantics', () => {
	test('inserting a proxy after decode does not inherit trust', async () => {
		startRuntime();
		const { proxy, counts } = createHostileObject();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function submit() {
  const data = JSON.parse(${JSON.stringify(JSON.stringify(envelope))});
  data.payload = globalThis.__hostile;
  explode({ recipient: data.payload, success: true });
}
`,
			'json-proxy-after.js',
		);
		Reflect.set(globalThis, '__hostile', proxy);
		try {
			const thrown = await throwAfter(() => submit());
			expect(explodedArg(thrown)).toMatchObject({
				kind: 'struct',
				entries: expect.arrayContaining([
					{ key: 'success', value: { kind: 'primitive', value: true } },
					{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
				]),
			});
			expect(isVerifiedOrdinary(proxy)).toBe(false);
			expect(counts.get).toBe(0);
		} finally {
			Reflect.deleteProperty(globalThis, '__hostile');
		}
	});

	test('nested arrays stay tagged and later cycles are circular', () => {
		startRuntime();
		const instrumented = instrumentBrowserSource(
			`
function decode(text) {
  const data = JSON.parse(text);
  data.self = data;
  return data;
}
`,
			probePath('json-nested.js'),
		);
		expect(instrumented.verificationFailed).toBeUndefined();
		const decode = expectFunction(new Function(`${instrumented.code}; return decode;`)());
		const data = decode(JSON.stringify({ items: [{ n: 1 }, { n: 2 }] }));
		const captured = captureValue(data);
		expect(captured.kind).toBe('struct');
		expect(structEntries(captured)?.self).toEqual({ kind: 'circular' });
		expect(structEntries(captured)?.items).toMatchObject({ kind: 'struct', array: true });
	});

	test('Promise identity, order, and rejection match the uninstrumented source', async () => {
		startRuntime();
		const source = `
async function load(url) {
  const response = await fetch(url);
  return await response.json();
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'json-promise.js',
			'load',
		);
		const order: string[] = [];
		await withFetch(envelope, async () => {
			const plainPending = expectFunction(plain)('/recipients');
			const instrumentedPending = expectFunction(instrumented)('/recipients');
			expect(plainPending).toBeInstanceOf(Promise);
			expect(instrumentedPending).toBeInstanceOf(Promise);
			void Promise.resolve().then(() => order.push('microtask'));
			void expectPromise(instrumentedPending).then(() => order.push('json'));
			const [plainValue, instrumentedValue] = await Promise.all([
				expectPromise(plainPending),
				expectPromise(instrumentedPending),
			]);
			expect(instrumentedValue).toEqual(plainValue);
			expect(order[0]).toBe('microtask');
		});
		const rejected = `
async function boom() {
  const response = new Response('not-json', { headers: { 'content-type': 'application/json' } });
  return await response.json();
}
`;
		const both = loadPlainAndBrowserInstrumented(rejected, 'json-reject.js', 'boom');
		const plainError = await expectPromise(expectFunction(both.plain)()).then(
			() => undefined,
			(error: unknown) => error,
		);
		const instrumentedError = await expectPromise(expectFunction(both.instrumented)()).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(instrumentedError).toBeInstanceOf(SyntaxError);
		expect(plainError).toBeInstanceOf(SyntaxError);
		expect(instrumentedError instanceof Error ? instrumentedError.message : '').toBe(
			plainError instanceof Error ? plainError.message : 'missing',
		);
	});
});
