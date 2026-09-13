import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState, registerBrowserIdentities } from '../src/browser-runtime.ts';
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
function explode(value) { throw new Error('blocked'); }
async function submit() {
  const data = await createRecipient({ name: 'Ada' });
  explode({ recipient: data.payload, success: true });
}
`;

describe('async JSON provenance through function boundaries', () => {
	test('return response.json() keeps verified provenance', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function a(response) {
  return response.json();
}
async function submit() {
  const response = await fetch('/recipients');
  const data = await a(response);
  explode({ recipient: data.payload, success: true });
}
`,
			'async-return-json.js',
		);
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		expect(recipientFrom(explodedArg(thrown))).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
				{ key: 'name', value: { kind: 'primitive', value: 'Pierre Mingels' } },
			]),
		});
	});

	test('return await response.json() keeps verified provenance', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function a(response) {
  return await response.json();
}
async function submit() {
  const response = await fetch('/recipients');
  const data = await a(response);
  explode({ recipient: data.payload, success: true });
}
`,
			'async-return-await-json.js',
		);
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		expect(recipientFrom(explodedArg(thrown))).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'wallet_address', value: { kind: 'primitive', value: '0x000000...' } },
			]),
		});
	});

	test('provenance survives several async helper layers', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function a(response) {
  return response.json();
}
async function b(response) {
  return a(response);
}
async function c(response) {
  return b(response);
}
async function submit() {
  const response = await fetch('/recipients');
  const data = await c(response);
  explode({ recipient: data.payload, success: true });
}
`,
			'async-layers.js',
		);
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		expect(recipientFrom(explodedArg(thrown))).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
			]),
		});
	});

	test('a delayed helper that later returns response.json() still tags', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function a(response) {
  await Promise.resolve();
  return response.json();
}
async function b(response) {
  return a(response);
}
async function submit() {
  const response = await fetch('/recipients');
  const data = await b(response);
  explode({ recipient: data.payload, success: true });
}
`,
			'async-delayed-return-json.js',
		);
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		expect(recipientFrom(explodedArg(thrown))).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'name', value: { kind: 'primitive', value: 'Pierre Mingels' } },
			]),
		});
	});

	test('a realistic layered fetch client expands data.payload', async () => {
		startRuntime();
		const submit = loadSubmit(layeredClient, 'async-layered-client.js');
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		expect(recipientFrom(explodedArg(thrown))).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
				{ key: 'country', value: { kind: 'primitive', value: 'Hungary' } },
			]),
		});
	});

	test('concurrent invocations do not mix provenance', async () => {
		startRuntime();
		const run = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function decode(response) {
  return response.json();
}
async function submit(left, right) {
  const first = decode(left);
  const second = decode(right);
  const a = await first;
  const b = await second;
  explode({ recipient: a.payload, other: b.payload, success: true });
}
`,
			'async-concurrent.js',
		);
		const thrown = await throwAfter(() => run(jsonResponse(envelope), jsonResponse(otherEnvelope)));
		const arg = explodedArg(thrown);
		expect(arg).toMatchObject({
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

	test('returning a Proxy of decoded JSON does not inherit trust', async () => {
		startRuntime();
		const { counts } = createHostileObject();
		const handler = {
			get(target: object, property: PropertyKey, receiver: unknown) {
				counts.get += 1;
				return Reflect.get(target, property, receiver);
			},
		};
		Reflect.set(globalThis, '__hostileHandler', handler);
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function wrap(response) {
  const data = await response.json();
  return new Proxy(data, globalThis.__hostileHandler);
}
async function submit() {
  const response = await fetch('/recipients');
  const data = await wrap(response);
  explode({ recipient: data, success: true });
}
`,
			'async-proxy-return.js',
		);
		try {
			const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
			expect(recipientFrom(explodedArg(thrown))).toMatchObject({
				kind: 'opaque',
				jsType: 'object',
			});
			expect(counts.get).toBeLessThanOrEqual(1);
		} finally {
			Reflect.deleteProperty(globalThis, '__hostileHandler');
		}
	});

	test('a rebuilt envelope with an unknown payload does not inherit trust', async () => {
		startRuntime();
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function wrap(response) {
  const data = await response.json();
  return { payload: globalThis.__unknown };
}
async function submit() {
  const response = await fetch('/recipients');
  const data = await wrap(response);
  explode({ recipient: data.payload, success: true });
}
`,
			'async-unknown-payload.js',
		);
		Reflect.set(globalThis, '__unknown', { id: 'rec_1', name: 'Pierre Mingels' });
		try {
			const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
			expect(recipientFrom(explodedArg(thrown))).toMatchObject({
				kind: 'opaque',
				jsType: 'object',
			});
		} finally {
			Reflect.deleteProperty(globalThis, '__unknown');
		}
	});

	test('rejected JSON promises keep the same error identity', async () => {
		startRuntime();
		const source = `
async function adopt(promise) {
  return promise;
}
async function wrap(response) {
  return response.json();
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'async-reject-identity.js',
			'{ adopt, wrap }',
		);
		if (!plain || typeof plain !== 'object') throw new Error('missing plain api');
		if (!instrumented || typeof instrumented !== 'object')
			throw new Error('missing instrumented api');
		const instrumentedAdopt = expectFunction(Reflect.get(instrumented, 'adopt'));
		const instrumentedWrap = expectFunction(Reflect.get(instrumented, 'wrap'));
		const started = (() => {
			try {
				return badJsonResponse().json();
			} catch (error) {
				return Promise.reject(error);
			}
		})();
		const [innerError, adoptedError] = await Promise.all([
			started.then(
				() => undefined,
				(error: unknown) => error,
			),
			expectPromise(instrumentedAdopt(started)).then(
				() => undefined,
				(error: unknown) => error,
			),
		]);
		expect(adoptedError).toBe(innerError);
		const plainError = await expectPromise(
			expectFunction(Reflect.get(plain, 'wrap'))(badJsonResponse()),
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		const wrappedError = await expectPromise(instrumentedWrap(badJsonResponse())).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(wrappedError).toBeInstanceOf(SyntaxError);
		expect(plainError).toBeInstanceOf(SyntaxError);
		expect(wrappedError instanceof Error ? wrappedError.message : '').toBe(
			plainError instanceof Error ? plainError.message : 'missing',
		);
	});

	test('catch and rethrow keep the thrown error identity', async () => {
		startRuntime();
		const source = `
async function wrap(response) {
  try {
    return await response.json();
  } catch (error) {
    throw error;
  }
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'async-catch-rethrow.js',
			'wrap',
		);
		const response = badJsonResponse();
		const copy = badJsonResponse();
		const plainError = await expectPromise(expectFunction(plain)(response)).then(
			() => undefined,
			(error: unknown) => error,
		);
		const instrumentedError = await expectPromise(expectFunction(instrumented)(copy)).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(instrumentedError).toBeInstanceOf(SyntaxError);
		expect(plainError).toBeInstanceOf(SyntaxError);
		expect(instrumentedError instanceof Error ? instrumentedError.message : '').toBe(
			plainError instanceof Error ? plainError.message : 'missing',
		);
	});

	test('Promise identity and microtask order match plain return response.json()', async () => {
		startRuntime();
		const source = `
async function wrap(response) {
  const inner = response.json();
  globalThis.__seenInner = inner;
  return inner;
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'async-promise-identity.js',
			'wrap',
		);
		const order: string[] = [];
		const plainOuter = expectFunction(plain)(jsonResponse(envelope));
		const seenPlain = Reflect.get(globalThis, '__seenInner');
		const instrumentedOuter = expectFunction(instrumented)(jsonResponse(envelope));
		const seenInstrumented = Reflect.get(globalThis, '__seenInner');
		expect(plainOuter).not.toBe(seenPlain);
		expect(instrumentedOuter).not.toBe(seenInstrumented);
		expect(plainOuter).toBeInstanceOf(Promise);
		expect(instrumentedOuter).toBeInstanceOf(Promise);
		void Promise.resolve().then(() => order.push('microtask'));
		void expectPromise(instrumentedOuter).then(() => order.push('json'));
		await Promise.all([expectPromise(plainOuter), expectPromise(instrumentedOuter)]);
		expect(order[0]).toBe('microtask');
		Reflect.deleteProperty(globalThis, '__seenInner');
	});

	test('Promise.race does not tag a winning unknown object or the race promise', async () => {
		startRuntime();
		Reflect.set(globalThis, '__unknownWinner', { payload: { id: 'fake', name: 'Stolen' } });
		const submit = loadSubmit(
			`
function explode(value) { throw new Error('blocked'); }
async function decode(response) {
  return response.json();
}
async function submit() {
  const response = await fetch('/recipients');
  const data = await Promise.race([
    Promise.resolve(globalThis.__unknownWinner),
    decode(response),
  ]);
  explode({ recipient: data.payload, success: true });
}
`,
			'async-promise-race.js',
		);
		try {
			const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
			expect(recipientFrom(explodedArg(thrown))).toMatchObject({
				kind: 'opaque',
				jsType: 'object',
			});
		} finally {
			Reflect.deleteProperty(globalThis, '__unknownWinner');
		}
	});

	test('does not patch Promise, fetch, or Response.prototype.json', () => {
		startRuntime();
		const json = Reflect.get(Response.prototype, 'json');
		expect(json).toBe(Response.prototype.json);
		expect(Reflect.get(json, 'name')).toBe('json');
		const then = Promise.prototype.then;
		const fetchFn = Reflect.get(globalThis, 'fetch');
		const source = `
async function a(response) { return response.json(); }
`;
		const instrumented = instrumentBrowserSource(source, probePath('async-no-patch.js'));
		expect(instrumented.verificationFailed).toBeUndefined();
		expectFunction(new Function(`${instrumented.code}; return a;`)());
		expect(Promise.prototype.then).toBe(then);
		expect(Reflect.get(globalThis, 'fetch')).toBe(fetchFn);
		expect(Reflect.get(Response.prototype, 'json')).toBe(json);
		expect(instrumented.code).not.toContain('.then(');
	});
});

describe('async JSON provenance costs', () => {
	test('measures layered-client inflation and adopt overhead', async () => {
		startRuntime({ profileCosts: true, settlingMs: 5 });
		const instrumented = instrumentBrowserSource(layeredClient, probePath('async-cost-client.js'));
		expect(instrumented.verificationFailed).toBeUndefined();
		if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
		const submit = expectFunction(new Function(`${instrumented.code}; return submit;`)());
		const started = performance.now();
		const thrown = await withFetch(envelope, () => throwAfter(() => submit()));
		const recipientMs = performance.now() - started;
		const captured = explodedArg(thrown);
		const payload = recipientFrom(captured);
		const report = {
			fullInflation: instrumented.code.length - layeredClient.length,
			fullGzip: gzipSync(Buffer.from(instrumented.code)).byteLength,
			sourceGzip: gzipSync(Buffer.from(layeredClient)).byteLength,
			recipientMs,
			capturedKind:
				captured && typeof captured === 'object' && 'kind' in captured ? captured.kind : undefined,
			payloadKind:
				payload && typeof payload === 'object' && 'kind' in payload ? payload.kind : undefined,
		};
		console.log(JSON.stringify(report));
		expect(instrumented.code.length).toBeGreaterThan(layeredClient.length);
		expect(payload).toMatchObject({ kind: 'struct' });
	});
});
