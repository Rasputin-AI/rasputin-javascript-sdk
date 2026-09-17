import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState } from '../src/browser-runtime.ts';
import { captureValue } from '../src/captured-value.ts';
import { expectFunction, loadInstrumented, startRuntime, withClick } from './helpers.ts';
import { createGetterObject, createHostileObject, createThenable } from './hostile.ts';

describe('browser capture safety', () => {
	test('captureValue does not read properties or then', () => {
		const { proxy, counts } = createHostileObject();
		const captured = captureValue(proxy);
		expect(captured).toEqual({ kind: 'opaque', jsType: 'object', array: false });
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

	test('instrumented calls do not trip getters, proxy traps, or custom then', () => {
		startRuntime();
		const { proxy, counts } = createHostileObject();
		const getter = createGetterObject();
		const thenable = createThenable();
		const source = `
function take(a, b, c) { return 1 }
function pass(value) { return value }
`;
		const take = expectFunction(loadInstrumented(source, 'safe-take.js', 'take'));
		const pass = expectFunction(loadInstrumented(source, 'safe-pass.js', 'pass'));
		expect(take(proxy, getter.object, thenable.thenable)).toBe(1);
		expect(pass(thenable.thenable)).toBe(thenable.thenable);
		expect(counts.get).toBe(0);
		expect(counts.thenReads).toBe(0);
		expect(counts.ownKeys).toBe(0);
		expect(counts.getOwnPropertyDescriptor).toBe(0);
		expect(getter.reads()).toBe(0);
		expect(thenable.reads()).toBe(0);
	});

	test('revoked proxies and throwing traps do not fail customer functions', () => {
		startRuntime();
		const revoked = Proxy.revocable({ a: 1 }, {});
		revoked.revoke();
		const throwing = new Proxy(
			{},
			{
				get() {
					throw new TypeError('trap');
				},
				has() {
					throw new TypeError('trap');
				},
			},
		);
		const source = `
function take(a, b) { return [a, b] }
`;
		const take = expectFunction(loadInstrumented(source, 'safe-revoke.js', 'take'));
		const result = take(revoked.proxy, throwing);
		expect(result).toEqual([revoked.proxy, throwing]);
		expect(captureValue(revoked.proxy)).toEqual({ kind: 'opaque', jsType: 'object' });
	});

	test('opaque objects are recorded as type markers, not walked values', async () => {
		startRuntime();
		const { proxy } = createHostileObject();
		const source = `
function explode(value) { throw new Error('boom') }
`;
		const explode = expectFunction(loadInstrumented(source, 'safe-explode.js', 'explode'));
		let thrown: unknown;
		try {
			withClick(() => explode(proxy));
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		const enter = snapshot?.events.find((event) => event.type === 'function_enter');
		expect(enter && enter.type === 'function_enter' ? enter.args?.[0] : undefined).toEqual({
			kind: 'opaque',
			jsType: 'object',
			array: false,
		});
	});
});
