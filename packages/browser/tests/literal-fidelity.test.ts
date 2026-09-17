import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState, registerBrowserIdentities } from '../src/browser-runtime.ts';
import { captureValue } from '../src/captured-value.ts';
import {
	expectFunction,
	loadPlainAndBrowserInstrumented,
	probePath,
	startRuntime,
	withClick,
} from './helpers.ts';
import { createGetterObject, createHostileObject } from './hostile.ts';

const objectValue = (value: unknown): object => {
	if (value === null || typeof value !== 'object') throw new Error('expected object');
	return value;
};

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

const loadBoth = (source: string, fileName: string, expression: string) =>
	loadPlainAndBrowserInstrumented(source, fileName, expression);

describe('compiler-known literal fidelity', () => {
	test('plain, nested, array, and shorthand literals keep structure without extra reads', () => {
		startRuntime();
		const source = `
function build(name, country, cart) {
  return {
    name,
    country,
    total: cart.total,
    nested: { ok: true },
    items: [name, country],
  };
}
`;
		const { plain, instrumented } = loadBoth(source, 'literal-plain.js', 'build');
		const cart = { total: 12 };
		const plainValue = expectFunction(plain)('Ada', 'HU', cart);
		const instrumentedValue = expectFunction(instrumented)('Ada', 'HU', cart);
		expect(instrumentedValue).toEqual(plainValue);
		expect(instrumentedValue).toEqual({
			name: 'Ada',
			country: 'HU',
			total: 12,
			nested: { ok: true },
			items: ['Ada', 'HU'],
		});
		const captured = captureValue(instrumentedValue);
		expect(captured.kind).toBe('struct');
		const entries = structEntries(captured);
		expect(entries?.name).toEqual({ kind: 'primitive', value: 'Ada' });
		expect(entries?.total).toEqual({ kind: 'primitive', value: 12 });
		expect(entries?.nested).toEqual({
			kind: 'struct',
			entries: [{ key: 'ok', value: { kind: 'primitive', value: true } }],
		});
		expect(entries?.items).toMatchObject({
			kind: 'struct',
			array: true,
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 'Ada' } },
				{ key: '1', value: { kind: 'primitive', value: 'HU' } },
			],
		});
	});

	test('getter values and hostile/revoked proxies keep application counts identical', () => {
		startRuntime();
		const getter = createGetterObject();
		const { proxy, counts } = createHostileObject();
		const revoked = Proxy.revocable({ a: 1 }, {});
		const source = `
function wrap(getterObject, proxy, revoked) {
  return { danger: getterObject.danger, proxy, revoked };
}
`;
		const { plain, instrumented } = loadBoth(source, 'literal-hostile.js', 'wrap');
		const before = { get: counts.get, danger: getter.reads() };
		const plainValue = expectFunction(plain)(getter.object, proxy, revoked.proxy);
		const mid = { get: counts.get, danger: getter.reads() };
		const instrumentedValue = expectFunction(instrumented)(getter.object, proxy, revoked.proxy);
		expect(Reflect.get(objectValue(instrumentedValue), 'danger')).toBe(
			Reflect.get(objectValue(plainValue), 'danger'),
		);
		expect(Reflect.get(objectValue(instrumentedValue), 'proxy')).toBe(proxy);
		expect(counts.get - mid.get).toBe(mid.get - before.get);
		expect(getter.reads() - mid.danger).toBe(mid.danger - before.danger);
		revoked.revoke();
		expect(captureValue(revoked.proxy)).toEqual({ kind: 'opaque', jsType: 'object' });
		expect(captureValue(instrumentedValue).kind).toBe('struct');
	});

	test('computed keys, spreads, and getter definitions stay semantically identical', () => {
		startRuntime();
		let keyReads = 0;
		const source = `
function mix(keyFn, extra) {
  return {
    [keyFn()]: 1,
    ...extra,
    get label() { return 'kept'; },
  };
}
`;
		const { plain, instrumented } = loadBoth(source, 'literal-mix.js', 'mix');
		const keyFn = () => {
			keyReads += 1;
			return 'id';
		};
		const extra = { more: 2 };
		const plainValue = expectFunction(plain)(keyFn, extra);
		const afterPlain = keyReads;
		const instrumentedValue = expectFunction(instrumented)(keyFn, extra);
		expect(keyReads - afterPlain).toBe(afterPlain);
		expect(Reflect.get(objectValue(instrumentedValue), 'id')).toBe(
			Reflect.get(objectValue(plainValue), 'id'),
		);
		expect(Reflect.get(objectValue(instrumentedValue), 'more')).toBe(
			Reflect.get(objectValue(plainValue), 'more'),
		);
		expect(Reflect.get(objectValue(instrumentedValue), 'label')).toBe(
			Reflect.get(objectValue(plainValue), 'label'),
		);
		const captured = captureValue(instrumentedValue);
		expect(captured.kind).toBe('struct');
		const mixed = structEntries(captured);
		expect(mixed?.id).toEqual({ kind: 'primitive', value: 1 });
		expect(mixed?.more).toEqual({ kind: 'primitive', value: 2 });
		expect(mixed?.label).toEqual({ kind: 'accessor' });
	});

	test('throwing constituent and same object passed onward keep identity', () => {
		startRuntime();
		const source = `
function boom() { return { x: fail() }; }
function fail() { throw new Error('literal'); }
function payload(name) { return { name }; }
function take(value) { return value; }
`;
		const { plain, instrumented } = loadBoth(source, 'literal-throw.js', '{ boom, payload, take }');
		if (!plain || typeof plain !== 'object') throw new Error('missing plain api');
		if (!instrumented || typeof instrumented !== 'object')
			throw new Error('missing instrumented api');
		expect(() => expectFunction(Reflect.get(plain, 'boom'))()).toThrow('literal');
		expect(() => expectFunction(Reflect.get(instrumented, 'boom'))()).toThrow('literal');
		const created = expectFunction(Reflect.get(instrumented, 'payload'))('Ada');
		expect(expectFunction(Reflect.get(instrumented, 'take'))(created)).toBe(created);
		expect(captureValue(created)).toEqual({
			kind: 'struct',
			entries: [{ key: 'name', value: { kind: 'primitive', value: 'Ada' } }],
		});
	});

	test('async return of a literal object stays structured', async () => {
		startRuntime();
		const source = `
async function load(name) {
  await Promise.resolve();
  return { name };
}
`;
		const { plain, instrumented } = loadBoth(source, 'literal-async.js', 'load');
		const [plainValue, instrumentedValue] = await Promise.all([
			expectFunction(plain)('Ada'),
			expectFunction(instrumented)('Ada'),
		]);
		expect(instrumentedValue).toEqual(plainValue);
		expect(captureValue(instrumentedValue).kind).toBe('struct');
	});

	test('unknown fetch-like objects stay opaque unless the callee returned a literal', async () => {
		startRuntime();
		const source = `
async function fetchSomething() { return Promise.resolve(globalThis.__foreignResponse); }
async function use() {
  const response = await fetchSomething();
  return response;
}
`;
		Reflect.set(globalThis, '__foreignResponse', { hidden: 1 });
		const { plain, instrumented } = loadBoth(source, 'literal-unknown.js', 'use');
		const [plainValue, instrumentedValue] = await Promise.all([
			expectFunction(plain)(),
			expectFunction(instrumented)(),
		]);
		expect(instrumentedValue).toBe(plainValue);
		expect(captureValue(instrumentedValue)).toEqual({
			kind: 'opaque',
			jsType: 'object',
			array: false,
		});
		Reflect.deleteProperty(globalThis, '__foreignResponse');
	});
});

describe('recipient-flow structured evidence', () => {
	test('defaultCreateRecipientPayload and createNewRecipient keep compiler-known fields', async () => {
		startRuntime();
		const source = `
const hasCreateRecipientErrors = (errors) => Object.values(errors).some(Boolean);
const validateCreateRecipient = (name, type, walletAddress, country) => {
  return { errors: { name: name ? null : 'required' } };
};
const defaultCreateRecipientPayload = (name, type, walletAddress, country) => ({
  name,
  type,
  wallet_address: walletAddress,
  country,
});
const createNewRecipient = async (input) => ({ success: true, recipient: input });
const submitCreateRecipientForm = async (name, type, walletAddress, country) => {
  const { errors } = validateCreateRecipient(name, type, walletAddress, country);
  if (hasCreateRecipientErrors(errors) || !type) {
    return { fieldErrors: errors, success: false };
  }
  const response = await createNewRecipient(
    defaultCreateRecipientPayload(name, type, walletAddress, country),
  );
  throw new Error('Critical: Function blocked');
  return response;
};
`;
		const instrumented = instrumentBrowserSource(
			source,
			probePath('submit-create-recipient-form.js'),
		);
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(instrumented.code).toContain('__rasputinK');
		if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
		const submit = expectFunction(
			new Function(`${instrumented.code}; return submitCreateRecipientForm;`)(),
		);
		let thrown: unknown;
		try {
			await withClick(() => submit('Pierre Mingels', 'INDIVIDUAL', '0x000000...', 'Hungary'));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.functions.map((fn) => fn.name)).toEqual(
			expect.arrayContaining([
				'validateCreateRecipient',
				'hasCreateRecipientErrors',
				'defaultCreateRecipientPayload',
				'createNewRecipient',
				'submitCreateRecipientForm',
			]),
		);
		const functionName = (functionId: string) =>
			snapshot?.functions.find((fn) => fn.functionId === functionId)?.name;
		const enterId = (name: string) => {
			const enter = snapshot?.events.find(
				(event) => event.type === 'function_enter' && functionName(event.functionId) === name,
			);
			return enter && enter.type === 'function_enter' ? enter.callId : undefined;
		};
		const predicateExit = snapshot?.events.find(
			(event) =>
				event.type === 'function_exit' && event.callId === enterId('hasCreateRecipientErrors'),
		);
		expect(predicateExit?.type).toBe('function_exit');
		expect(
			predicateExit && predicateExit.type === 'function_exit'
				? predicateExit.returnValue
				: 'missing',
		).toEqual({ kind: 'primitive', value: false });
		const payloadReturn = snapshot?.events.find(
			(event) =>
				event.type === 'function_exit' && event.callId === enterId('defaultCreateRecipientPayload'),
		);
		expect(
			payloadReturn && payloadReturn.type === 'function_exit'
				? payloadReturn.returnValue
				: undefined,
		).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'name', value: { kind: 'primitive', value: 'Pierre Mingels' } },
				{ key: 'type', value: { kind: 'primitive', value: 'INDIVIDUAL' } },
				{ key: 'wallet_address', value: { kind: 'primitive', value: '0x000000...' } },
				{ key: 'country', value: { kind: 'primitive', value: 'Hungary' } },
			]),
		});
		const createEnter = snapshot?.events.find(
			(event) => event.type === 'function_enter' && event.callId === enterId('createNewRecipient'),
		);
		expect(
			createEnter && createEnter.type === 'function_enter' ? createEnter.args?.[0] : undefined,
		).toMatchObject({
			kind: 'struct',
		});
		const createReturn = snapshot?.events.find(
			(event) => event.type === 'function_exit' && event.callId === enterId('createNewRecipient'),
		);
		expect(
			createReturn && createReturn.type === 'function_exit' ? createReturn.returnValue : undefined,
		).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'success', value: { kind: 'primitive', value: true } },
				{
					key: 'recipient',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'name', value: { kind: 'primitive', value: 'Pierre Mingels' } },
							{ key: 'type', value: { kind: 'primitive', value: 'INDIVIDUAL' } },
							{ key: 'wallet_address', value: { kind: 'primitive', value: '0x000000...' } },
							{ key: 'country', value: { kind: 'primitive', value: 'Hungary' } },
						]),
					},
				},
			]),
		});
	});
});
