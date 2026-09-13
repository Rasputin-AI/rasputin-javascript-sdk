import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState, registerBrowserIdentities } from '../src/browser-runtime.ts';
import {
	captureValue,
	isVerifiedOrdinary,
	tagJsonParseResult,
	tagVerifiedOrdinary,
} from '../src/captured-value.ts';
import {
	expectFunction,
	loadPlainAndBrowserInstrumented,
	probePath,
	startRuntime,
	withClick,
} from './helpers.ts';
import { createGetterObject, createHostileObject } from './hostile.ts';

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

const snapshotArg = (thrown: unknown, name: string, role: 'args' | 'return') => {
	const snapshot = getBrowserErrorState(thrown);
	const functionName = (functionId: string) =>
		snapshot?.functions.find((fn) => fn.functionId === functionId)?.name;
	const enter = snapshot?.events.find(
		(event) => event.type === 'function_enter' && functionName(event.functionId) === name,
	);
	const callId = enter && enter.type === 'function_enter' ? enter.callId : undefined;
	if (role === 'args') {
		return enter && enter.type === 'function_enter' ? enter.args?.[0] : undefined;
	}
	const exit = snapshot?.events.find(
		(event) => event.type === 'function_exit' && event.callId === callId,
	);
	return exit && exit.type === 'function_exit' ? exit.returnValue : undefined;
};

const runThrowing = (source: string, fileName: string, expression: string, args: unknown[]) => {
	const instrumented = instrumentBrowserSource(source, probePath(fileName));
	expect(instrumented.verificationFailed).toBeUndefined();
	if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
	const target = expectFunction(new Function(`${instrumented.code}; return (${expression});`)());
	let thrown: unknown;
	try {
		withClick(() => target(...args));
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(Error);
	return thrown;
};

describe('verified ordinary identity + descriptor snapshot', () => {
	test('mutation after construction is captured as current state', () => {
		startRuntime();
		const thrown = runThrowing(
			`
function explode(value) { throw new Error('x'); }
function run() {
  const errors = {};
  errors.name = 'Required';
  explode(errors);
}
`,
			'provenance-mutate.js',
			'run',
			[],
		);
		expect(snapshotArg(thrown, 'explode', 'args')).toEqual({
			kind: 'struct',
			entries: [{ key: 'name', value: { kind: 'primitive', value: 'Required' } }],
		});
	});

	test('ordinary parent expands while a nested proxy stays opaque', () => {
		startRuntime();
		const { proxy, counts } = createHostileObject();
		const thrown = runThrowing(
			`
function explode(value) { throw new Error('x'); }
function run(unknownProxy) {
  const ordinary = { n: 1 };
  const outer = { child: ordinary };
  outer.child = unknownProxy;
  explode(outer);
}
`,
			'provenance-nested-proxy.js',
			'run',
			[proxy],
		);
		expect(snapshotArg(thrown, 'explode', 'args')).toEqual({
			kind: 'struct',
			entries: [{ key: 'child', value: { kind: 'opaque', jsType: 'object', array: false } }],
		});
		expect(counts).toEqual({
			get: 0,
			set: 0,
			has: 0,
			ownKeys: 0,
			getOwnPropertyDescriptor: 0,
			thenReads: 0,
			valueOf: 0,
			toString: 0,
		});
	});

	test('getters, direct proxies, revoked proxies, and cycles do not execute user code', () => {
		startRuntime();
		const getter = createGetterObject();
		const { proxy, counts } = createHostileObject();
		const revoked = Proxy.revocable({ a: 1 }, {});
		const tagged = tagVerifiedOrdinary({
			safe: 1,
			danger: getter.object,
			proxy,
		});
		const captured = captureValue(tagged);
		expect(structEntries(captured)?.safe).toEqual({ kind: 'primitive', value: 1 });
		expect(structEntries(captured)?.danger).toEqual({
			kind: 'opaque',
			jsType: 'object',
			array: false,
		});
		expect(structEntries(captured)?.proxy).toEqual({
			kind: 'opaque',
			jsType: 'object',
			array: false,
		});
		expect(getter.reads()).toBe(0);
		expect(counts.get).toBe(0);
		expect(counts.ownKeys).toBe(0);
		expect(counts.getOwnPropertyDescriptor).toBe(0);
		revoked.revoke();
		expect(isVerifiedOrdinary(revoked.proxy)).toBe(false);
		expect(captureValue(revoked.proxy)).toEqual({ kind: 'opaque', jsType: 'object' });

		const a: { n: number; b?: object } = { n: 1 };
		const b = { a };
		a.b = b;
		tagVerifiedOrdinary(a);
		tagVerifiedOrdinary(b);
		const cyclic = captureValue(a);
		expect(structEntries(cyclic)?.n).toEqual({ kind: 'primitive', value: 1 });
		const nested = structEntries(cyclic)?.b;
		expect(structEntries(nested)?.a).toEqual({ kind: 'circular' });

		const child = { n: 1 };
		const diamond = { left: child, right: child };
		tagVerifiedOrdinary(child);
		tagVerifiedOrdinary(diamond);
		const shared = captureValue(diamond);
		expect(structEntries(shared)?.left).toMatchObject({ kind: 'struct' });
		expect(structEntries(shared)?.right).toEqual({ kind: 'shared' });
	});

	test('tagged arrays with extra keys are partial, not complete', () => {
		const items = [1, 2];
		Reflect.set(items, 'foo', 'extra');
		tagVerifiedOrdinary(items);
		expect(captureValue(items)).toMatchObject({
			kind: 'struct',
			array: true,
			truncated: true,
			reason: 'omitted_extra_keys',
		});
	});

	test('byte overflow is max_bytes, not max_nodes', () => {
		const fat: Record<string, string> = {};
		tagVerifiedOrdinary(fat);
		const chunk = 'x'.repeat(400);
		for (let index = 0; index < 30; index += 1) fat[`k${index}`] = chunk;
		const captured = captureValue(fat);
		expect(captured).toMatchObject({
			kind: 'struct',
			truncated: true,
			reason: 'max_bytes',
		});
	});

	test('ownKeys failure on a verified object stays opaque, not {}', () => {
		const value = new Proxy(
			{},
			{
				ownKeys() {
					throw new Error('no-keys');
				},
			},
		);
		tagVerifiedOrdinary(value);
		expect(captureValue(value)).toEqual({ kind: 'opaque', jsType: 'object' });
	});

	test('accessors on a tagged identity are recorded without invoking them', () => {
		const reads = { count: 0 };
		const object: { label?: string } = {};
		Reflect.defineProperty(object, 'label', {
			configurable: true,
			enumerable: true,
			get() {
				reads.count += 1;
				return 'kept';
			},
		});
		tagVerifiedOrdinary(object);
		expect(captureValue(object)).toEqual({
			kind: 'struct',
			entries: [{ key: 'label', value: { kind: 'accessor' } }],
		});
		expect(reads.count).toBe(0);
	});

	test('arrays, huge-key objects, and depth limits stay bounded after the walk starts', () => {
		const items = [1, 2, 3, 4];
		tagVerifiedOrdinary(items);
		expect(captureValue(items)).toMatchObject({
			kind: 'struct',
			array: true,
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 1 } },
				{ key: '1', value: { kind: 'primitive', value: 2 } },
				{ key: '2', value: { kind: 'primitive', value: 3 } },
				{ key: '3', value: { kind: 'primitive', value: 4 } },
			],
		});

		const wide: Record<string, number> = {};
		tagVerifiedOrdinary(wide);
		for (let index = 0; index < 40; index += 1) wide[`k${index}`] = index;
		const capturedWide = captureValue(wide);
		expect(capturedWide).toMatchObject({
			kind: 'struct',
			truncated: true,
			reason: 'max_keys',
		});
		expect(capturedWide.kind === 'struct' ? capturedWide.entries.length : -1).toBe(30);

		const huge: Record<string, number> = {};
		tagVerifiedOrdinary(huge);
		for (let index = 0; index < 10_000; index += 1) huge[`k${index}`] = index;
		const capturedHuge = captureValue(huge);
		expect(capturedHuge).toEqual({
			kind: 'struct',
			entries: [],
			truncated: true,
			reason: 'wide_object',
		});

		const deep = { a: { b: { c: { d: { e: 1 } } } } };
		tagVerifiedOrdinary(deep);
		tagVerifiedOrdinary(deep.a);
		tagVerifiedOrdinary(deep.a.b);
		tagVerifiedOrdinary(deep.a.b.c);
		tagVerifiedOrdinary(deep.a.b.c.d);
		const capturedDeep = captureValue(deep);
		const a = structEntries(capturedDeep)?.a;
		const b = structEntries(a)?.b;
		const c = structEntries(b)?.c;
		expect(c).toMatchObject({ kind: 'struct', truncated: true, reason: 'max_depth' });
	});

	test('a Svelte-like reactive proxy nested in an ordinary object does not take a dependency', () => {
		const effect = { reads: 0 };
		const state = new Proxy(
			{ total: 3 },
			{
				get(inner, property, receiver) {
					effect.reads += 1;
					return Reflect.get(inner, property, receiver);
				},
			},
		);
		startRuntime();
		const thrown = runThrowing(
			`
function explode(value) { throw new Error('x'); }
function run(state) {
  const outer = { child: { n: 1 } };
  outer.child = state;
  explode(outer);
}
`,
			'provenance-svelte-like.js',
			'run',
			[state],
		);
		expect(snapshotArg(thrown, 'explode', 'args')).toEqual({
			kind: 'struct',
			entries: [{ key: 'child', value: { kind: 'opaque', jsType: 'object', array: false } }],
		});
		expect(effect.reads).toBe(0);
	});
});

describe('dummy recipient vs real Eden JSON decode', () => {
	test('literal createNewRecipient expands response.recipient from the tagged input identity', async () => {
		startRuntime();
		const source = `
const defaultCreateRecipientPayload = (name, type, walletAddress, country) => ({
  name,
  type,
  wallet_address: walletAddress,
  country,
});
const createNewRecipient = async (input) => ({ success: true, recipient: input });
const submit = async (name, type, walletAddress, country) => {
  const response = await createNewRecipient(
    defaultCreateRecipientPayload(name, type, walletAddress, country),
  );
  throw new Error('Critical: Function blocked');
  return response;
};
`;
		const instrumented = instrumentBrowserSource(
			source,
			probePath('provenance-dummy-recipient.js'),
		);
		if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
		const submit = expectFunction(new Function(`${instrumented.code}; return submit;`)());
		let thrown: unknown;
		try {
			await withClick(() => submit('Pierre Mingels', 'INDIVIDUAL', '0x000000...', 'Hungary'));
		} catch (error) {
			thrown = error;
		}
		const returned = snapshotArg(thrown, 'createNewRecipient', 'return');
		expect(returned).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'success', value: { kind: 'primitive', value: true } },
				{
					key: 'recipient',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'name', value: { kind: 'primitive', value: 'Pierre Mingels' } },
							{ key: 'wallet_address', value: { kind: 'primitive', value: '0x000000...' } },
						]),
					},
				},
			]),
		});
	});

	test('Eden onResponse + Response.json leaves data.payload opaque even with JSON.parse tagging', async () => {
		startRuntime({ tagJsonParse: true });
		const body = {
			payload: {
				id: 'rec_1',
				name: 'Pierre Mingels',
				wallet_address: '0x000000...',
				country: 'Hungary',
				type: 'INDIVIDUAL',
			},
		};
		const response = new Response(JSON.stringify(body), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
		const onResponse = (incoming: Response) => {
			if (incoming.headers.get('content-type')?.includes('application/json')) {
				if (incoming.ok) return incoming.json();
				throw incoming.json();
			}
			return undefined;
		};
		const data = await onResponse(response);
		expect(isVerifiedOrdinary(data)).toBe(false);
		if (!data || typeof data !== 'object' || !('payload' in data)) {
			throw new Error('expected decoded payload');
		}
		expect(isVerifiedOrdinary(data.payload)).toBe(false);
		const source = `
const createNewRecipient = async (data) => ({ recipient: data.payload, success: true });
const submit = async (data) => {
  const response = await createNewRecipient(data);
  throw new Error('blocked');
  return response;
};
`;
		const thrown = await (async () => {
			const instrumented = instrumentBrowserSource(source, probePath('provenance-eden.js'));
			if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
			const submit = expectFunction(new Function(`${instrumented.code}; return submit;`)());
			try {
				await withClick(() => submit(data));
			} catch (error) {
				return error;
			}
			throw new Error('expected throw');
		})();
		const returned = snapshotArg(thrown, 'createNewRecipient', 'return');
		expect(returned).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'success', value: { kind: 'primitive', value: true } },
				{ key: 'recipient', value: { kind: 'opaque', jsType: 'object', array: false } },
			]),
		});
	});

	test('JSON.parse without a reviver can mark decoded payload identities as ordinary', async () => {
		startRuntime({ tagJsonParse: true });
		const source = `
const decode = (text) => JSON.parse(text);
const createNewRecipient = async (data) => ({ recipient: data.payload, success: true });
const submit = async (text) => {
  const data = decode(text);
  const response = await createNewRecipient(data);
  throw new Error('blocked');
  return response;
};
`;
		const instrumented = instrumentBrowserSource(source, probePath('provenance-json-parse.js'));
		if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
		const submit = expectFunction(new Function(`${instrumented.code}; return submit;`)());
		let thrown: unknown;
		try {
			await withClick(() =>
				submit(
					JSON.stringify({
						payload: {
							id: 'rec_1',
							name: 'Pierre Mingels',
							wallet_address: '0x000000...',
							country: 'Hungary',
						},
					}),
				),
			);
		} catch (error) {
			thrown = error;
		}
		const returned = snapshotArg(thrown, 'createNewRecipient', 'return');
		expect(returned).toMatchObject({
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

	test('JSON.parse with a reviver is not trusted, including when it returns a proxy', () => {
		startRuntime({ tagJsonParse: true });
		const { proxy, counts } = createHostileObject();
		const parsed = JSON.parse('{"payload":{"id":1}}', (_key, value) =>
			value && typeof value === 'object' && 'id' in value ? proxy : value,
		);
		expect(isVerifiedOrdinary(parsed)).toBe(false);
		expect(captureValue(parsed)).toEqual({ kind: 'opaque', jsType: 'object', array: false });
		expect(counts.get).toBe(0);
		expect(counts.ownKeys).toBe(0);
	});

	test('Promise identity, rejection handling, and Response.json stay unchanged', async () => {
		startRuntime({ tagJsonParse: true });
		const response = new Response(JSON.stringify({ ok: true }), {
			headers: { 'content-type': 'application/json' },
		});
		const pending = response.json();
		expect(pending).toBeInstanceOf(Promise);
		const order: string[] = [];
		const first = Promise.resolve('microtask');
		void first.then(() => order.push('microtask'));
		void pending.then(() => order.push('json'));
		const rejected = Promise.reject(new Error('same'));
		const seen: unknown[] = [];
		await rejected.catch((error) => {
			seen.push(error);
		});
		await pending;
		await first;
		expect(order[0]).toBe('microtask');
		expect(seen[0]).toBeInstanceOf(Error);
		expect((seen[0] instanceof Error && seen[0].message) || '').toBe('same');
	});
});

describe('plain vs instrumented provenance identity', () => {
	test('tagged literals keep object identity with the uninstrumented source', () => {
		startRuntime();
		const source = `
function build(name) {
  const errors = {};
  errors.name = name;
  return errors;
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'provenance-id.js',
			'build',
		);
		const plainValue = expectFunction(plain)('Required');
		const instrumentedValue = expectFunction(instrumented)('Required');
		expect(instrumentedValue).toEqual(plainValue);
		expect(captureValue(instrumentedValue)).toEqual({
			kind: 'struct',
			entries: [{ key: 'name', value: { kind: 'primitive', value: 'Required' } }],
		});
		expect(captureValue(plainValue).kind).toBe('opaque');
	});

	test('tagJsonParseResult does not inherit trust onto a later proxy child', () => {
		const data = tagJsonParseResult({
			payload: { id: 'rec_1', name: 'Ada' },
		});
		if (!data || typeof data !== 'object' || !('payload' in data)) {
			throw new Error('expected payload');
		}
		const { proxy, counts } = createHostileObject();
		Reflect.set(data, 'payload', proxy);
		const captured = captureValue(data);
		expect(structEntries(captured)?.payload).toEqual({
			kind: 'opaque',
			jsType: 'object',
			array: false,
		});
		expect(counts.get).toBe(0);
		expect(counts.ownKeys).toBe(0);
	});
});
