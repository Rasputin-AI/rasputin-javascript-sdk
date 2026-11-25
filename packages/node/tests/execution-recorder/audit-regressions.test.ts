import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import {
	recordInstrumentationManifestDelta,
	resetInstrumentationManifestRegistry,
} from '../../src/auto-instrumentation/instrumentation-manifest-registry';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { ExecutionJournal, KIND_EXIT } from '../../src/execution-recorder/execution-journal';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { safeSerialize } from '../../src/execution-recorder/safe-serialize';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetAutomaticExecutionRuntime();
	resetInstrumentationManifestRegistry();
});

describe('audit regressions', () => {
	test('does not run array getters or a throwing function name during serialize', () => {
		let arrayGot = 0;
		const items: unknown[] = [];
		Object.defineProperty(items, '0', {
			enumerable: true,
			get() {
				arrayGot += 1;
				return 'secret';
			},
		});
		items.length = 1;
		const named = () => {};
		Object.defineProperty(named, 'name', {
			get() {
				throw new Error('name getter');
			},
		});

		expect(() => safeSerialize({ items, named })).not.toThrow();
		expect(arrayGot).toBe(0);
	});

	test('preserves an own __proto__ data property through JSON encoding', () => {
		const value = Object.create(null);
		Object.defineProperty(value, '__proto__', {
			value: { polluted: true },
			enumerable: true,
			writable: true,
			configurable: true,
		});
		const serialized = safeSerialize(value) as object;
		expect(Object.getPrototypeOf(serialized)).toBeNull();
		expect(JSON.stringify(serialized)).toContain('__rasputin_fields');
		expect(JSON.stringify(serialized)).toContain('__proto__');
		expect(JSON.stringify(serialized)).toContain('polluted');
		expect(Object.keys(serialized)).not.toContain('__proto__');
	});

	test('keeps Map entries keyed password and tags special numbers for JSON', () => {
		const serialized = safeSerialize({
			map: new Map([['password', 'hunter2']]),
			nan: Number.NaN,
			inf: Number.POSITIVE_INFINITY,
			negZero: -0,
		}) as {
			map: { entries: unknown[] };
			nan: unknown;
			inf: unknown;
			negZero: unknown;
		};
		expect(serialized.map.entries[0]).toEqual(['password', 'hunter2']);
		expect(JSON.stringify(serialized.nan)).toBe('{"__rasputin_type":"NaN"}');
		expect(JSON.stringify(serialized.inf)).toBe('{"__rasputin_type":"Infinity"}');
		expect(JSON.stringify(serialized.negZero)).toBe('{"__rasputin_type":"-0"}');
	});

	test('does not activate thenables from traced functions', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		let thenCalled = 0;
		const thenable = {
			// biome-ignore lint/suspicious/noThenProperty: hostile thenable probe
			then() {
				thenCalled += 1;
				return Promise.resolve('ok');
			},
		};
		const tracedThenable = execution.trace('src/async.ts:thenable', () => thenable);

		const scope = execution.createScope({ kind: 'custom', name: 'promise-identity' });
		const lazy = scope.run(() => tracedThenable());
		scope.finish();

		expect(lazy).toBe(thenable);
		expect(thenCalled).toBe(0);
	});

	test('does not let a throwing function name prevent the application callback', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const exploding = () => {};
		Object.defineProperty(exploding, 'name', {
			get() {
				throw new Error('name getter');
			},
		});
		let ran = false;
		const work = execution.trace('src/work.ts:work', (_value: unknown) => {
			ran = true;
			return 1;
		});
		const scope = execution.createScope({ kind: 'custom' });
		expect(scope.run(() => work(exploding))).toBe(1);
		scope.finish();
		expect(ran).toBe(true);
	});

	test('captures suppressed throwing-call arguments at throw time', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 1,
		});
		const child = execution.trace('src/burst.ts:child', (value: { x: number }) => {
			if (value.x === 1) {
				value.x = 2;
				throw new Error('child-failed');
			}
			return value.x;
		});
		const parent = execution.trace('src/burst.ts:parent', () => {
			child({ x: 0 });
			child({ x: 1 });
			throw new Error('parent-failed');
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, parent);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const childThrows = state?.events.filter((event) => event.type === 'function_throw') ?? [];
		const childThrow = childThrows.find((event) => event.callId !== 1);
		const enter = state?.events.find(
			(event) => event.type === 'function_enter' && event.callId === childThrow?.callId,
		);
		expect(enter?.type === 'function_enter' ? enter.args?.[0] : undefined).toEqual({ x: 2 });
		expect(enter?.type === 'function_enter' ? enter.capturedAt : undefined).toBe('throw');
	});

	test('does not release recorder memory while instrumented async calls are still in flight after finish', async () => {
		const source = `
async function pending(late) {
  await late;
  return 'done';
}
`;
		const filePath = resolve('packages/node/tests/execution-recorder/fixtures/late.ts');
		const transformed = transformSource(source, { filePath });
		if (!transformed) throw new Error('transform failed');
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const pending = new Function(`${transformed.code}; return pending;`)() as (
			late: Promise<string>,
		) => Promise<string>;
		let resolveLate!: (value: string) => void;
		const late = new Promise<string>((resolve) => {
			resolveLate = resolve;
		});
		const scope = execution.createScope({ kind: 'custom' });
		try {
			scope.run(() => pending(late));
			scope.finish();
			expect(execution.getStats().activeEstimatedBytes).toBeGreaterThan(0);
			resolveLate('done');
			await late;
			await Bun.sleep(50);
			expect(execution.getStats().activeEstimatedBytes).toBe(0);
		} finally {
			uninstall();
		}
	});

	test('keeps error snapshot bytes accounted after the execution finishes', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const error = new Error('retain-me');
		const fail = execution.trace('src/err.ts:fail', () => {
			throw error;
		});
		try {
			runScoped(execution, { kind: 'job' }, fail);
		} catch {
			// expected
		}
		errorState(execution, error);
		expect(execution.getStats().activeEstimatedBytes).toBe(0);
		expect(errorState(execution, error)?.events.length).toBeGreaterThan(0);
	});

	test('counts dropped terminal events when journal growth is refused', () => {
		const journal = new ExecutionJournal(40);
		journal.onGrow = () => false;
		journal.notePlan(1);
		for (let callId = 1; callId <= 20; callId++) {
			journal.startCall(1, callId, undefined, BigInt(callId), [callId]);
		}
		for (let callId = 1; callId <= 20; callId++) {
			journal.finishCall(KIND_EXIT, callId, BigInt(callId + 20), 1n, callId);
		}
		expect(journal.eventCount).toBe(32);
		expect(journal.dropped).toBeGreaterThan(0);
		expect(journal.hasOpenCalls).toBeTrue();
	});

	test('captures a password property on arguments for ingest redaction', () => {
		const source = `
function work(obj) {
  const value = obj.password;
  throw new Error('leaked');
  return 1;
}
`;
		const filePath = resolve('packages/node/tests/execution-recorder/fixtures/password.ts');
		const transformed = transformSource(source, { filePath });
		if (!transformed) throw new Error('transform failed');
		recordInstrumentationManifestDelta(filePath, transformed.delta);
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const work = new Function(`${transformed.code}; return work;`)() as (obj: {
			password: string;
		}) => void;
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () => work({ password: 'hunter2' }));
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const state = errorState(execution, thrown);
		expect(JSON.stringify(state)).toContain('hunter2');
	});

	test('journal startCall failures still run the application callback', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const original = ExecutionJournal.prototype.startCall;
		ExecutionJournal.prototype.startCall = () => {
			throw new Error('journal-start');
		};
		let ran = false;
		const work = execution.trace('src/start.ts:work', () => {
			ran = true;
			return 7;
		});
		try {
			expect(runScoped(execution, { kind: 'custom' }, work)).toBe(7);
			expect(ran).toBe(true);
		} finally {
			ExecutionJournal.prototype.startCall = original;
		}
	});

	test('does not execute function-name getters, toStringTag, proxies, or Buffer methods', () => {
		let nameReads = 0;
		const fn = () => {};
		Object.defineProperty(fn, 'name', {
			get() {
				nameReads += 1;
				return 'secret';
			},
		});
		let tagReads = 0;
		const tagged = {};
		Object.defineProperty(tagged, Symbol.toStringTag, {
			get() {
				tagReads += 1;
				return 'Map';
			},
		});
		let traps = 0;
		const proxy = new Proxy(
			{ ok: 1 },
			{
				get(_target, key) {
					traps += 1;
					return key === 'ok' ? 1 : undefined;
				},
				getOwnPropertyDescriptor() {
					traps += 1;
					return { configurable: true, enumerable: true, value: 1 };
				},
				ownKeys() {
					traps += 1;
					return ['ok'];
				},
			},
		);
		let bufferCalls = 0;
		const buffer = Buffer.from('abc');
		Object.defineProperty(buffer, 'subarray', {
			configurable: true,
			value: (start?: number, end?: number) => {
				bufferCalls += 1;
				return Buffer.prototype.subarray.call(buffer, start, end);
			},
		});
		expect(() =>
			safeSerialize({ fn, tagged, proxy, buffer, err: new TypeError('boom') }),
		).not.toThrow();
		expect(nameReads).toBe(0);
		expect(tagReads).toBe(0);
		expect(traps).toBe(0);
		expect(bufferCalls).toBe(0);
		const serialized = safeSerialize(new TypeError('boom')) as { name?: string; stack?: string };
		expect(serialized.name).toBe('TypeError');
		expect(typeof serialized.stack).toBe('string');
	});

	test('counts Map entry bytes against the serialization budget', () => {
		const secret = 's'.repeat(400);
		const serialized = safeSerialize(new Map([['password', secret]]), {
			maxSerializedValueBytes: 180,
		});
		expect(JSON.stringify(serialized).length).toBeLessThanOrEqual(180);
	});

	test('does not charge discarded snapshots for suppressed successful calls', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 1,
		});
		const child = execution.trace('src/repeat.ts:child', (value: { x: number }) => value.x);
		const parent = execution.trace('src/repeat.ts:parent', () => {
			for (let index = 0; index < 50; index++) child({ x: index });
			throw new Error('suppressed-budget');
		});
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, parent);
		} catch (error) {
			thrown = error;
		}
		const stats = execution.getStats();
		errorState(execution, thrown);
		expect(stats.valuesDroppedByMemoryBudget).toBe(0);
		expect(stats.activeEstimatedBytes).toBeLessThan(20_000);
	});

	test('captures custom and dynamic keys on arguments without local redaction', () => {
		const source = `
function work(obj, key, map) {
  const a = obj[key];
  const b = obj.privateField;
  const c = map.get('password');
  throw new Error('roots');
  return a + b + c;
}
`;
		const filePath = resolve('packages/node/tests/execution-recorder/fixtures/roots.ts');
		const transformed = transformSource(source, { filePath });
		if (!transformed) throw new Error('transform failed');
		recordInstrumentationManifestDelta(filePath, transformed.delta);
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			redactKeys: ['privateField'],
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const work = new Function(`${transformed.code}; return work;`)() as (
			obj: Record<string, string>,
			key: string,
			map: Map<string, string>,
		) => void;
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () =>
				work(
					{ privateField: 'hidden', password: 'hunter2' },
					'password',
					new Map([['password', 'hunter2']]),
				),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const encoded = JSON.stringify(errorState(execution, thrown));
		expect(encoded).toContain('hunter2');
		expect(encoded).toContain('hidden');
	});

	test('keeps destructured arrow parameters mutable', () => {
		const source = 'const f=({x})=>{x++;return x;};';
		const transformed = transformSource(source, {
			filePath: resolve('packages/node/tests/execution-recorder/fixtures/mutable-param.js'),
		});
		if (!transformed) throw new Error('transform failed');
		const f = new Function(`${transformed.code}; return f;`)() as (value: { x: number }) => number;
		expect(f({ x: 1 })).toBe(2);
	});

	test('journal notePlan failures still run the application callback', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const original = ExecutionJournal.prototype.notePlan;
		ExecutionJournal.prototype.notePlan = () => {
			throw new Error('journal-note');
		};
		let ran = false;
		const work = execution.trace('src/note.ts:work', () => {
			ran = true;
			return 7;
		});
		try {
			expect(runScoped(execution, { kind: 'custom' }, work)).toBe(7);
			expect(ran).toBe(true);
		} finally {
			ExecutionJournal.prototype.notePlan = original;
		}
	});

	test('does not execute error-stack getters, function-proxy traps, or constructor-name getters', () => {
		let stackReads = 0;
		const error = new Error('synthetic');
		Object.defineProperty(error, 'stack', {
			configurable: true,
			get() {
				stackReads += 1;
				return 'synthetic stack';
			},
		});
		let proxyFunctionTraps = 0;
		const proxied = new Proxy(
			function proxied() {
				return 1;
			},
			{
				getOwnPropertyDescriptor(target, key) {
					proxyFunctionTraps += 1;
					return Reflect.getOwnPropertyDescriptor(target, key);
				},
			},
		);
		let constructorNameReads = 0;
		const ctor = () => 1;
		Object.defineProperty(ctor, 'name', {
			get() {
				constructorNameReads += 1;
				return 'synthetic';
			},
		});
		expect(() => safeSerialize(error)).not.toThrow();
		expect(() => safeSerialize(proxied)).not.toThrow();
		expect(() => safeSerialize(Object.create({ constructor: ctor }))).not.toThrow();
		expect(stackReads).toBe(0);
		expect(proxyFunctionTraps).toBe(0);
		expect(constructorNameReads).toBe(0);
	});

	test('instrumentation does not re-evaluate dynamic keys and captures secrets for ingest', () => {
		const source = `
function work(obj, objectKey, map, mapKey) {
  const fromObject = obj[objectKey()];
  const fromMap = map.get(mapKey());
  throw new Error('dynamic-key');
  return fromObject + fromMap;
}
`;
		const filePath = resolve('packages/node/tests/execution-recorder/fixtures/dynamic-key.js');
		const transformed = transformSource(source, { filePath });
		if (!transformed) throw new Error('transform failed');
		recordInstrumentationManifestDelta(filePath, transformed.delta);
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const work = new Function(`${transformed.code}; return work;`)() as (
			obj: Record<string, string>,
			objectKey: () => string,
			map: Map<string, string>,
			mapKey: () => string,
		) => void;
		let objectKeys = 0;
		let mapKeys = 0;
		const flipping = (count: () => number, bump: () => void) => () => {
			bump();
			return count() === 1 ? 'password' : 'public';
		};
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () =>
				work(
					{ password: 'hunter2', public: 'ok' },
					flipping(
						() => objectKeys,
						() => {
							objectKeys += 1;
						},
					),
					new Map([
						['password', 'hunter2'],
						['public', 'ok'],
					]),
					flipping(
						() => mapKeys,
						() => {
							mapKeys += 1;
						},
					),
				),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();
		expect(objectKeys).toBe(1);
		expect(mapKeys).toBe(1);
		expect(JSON.stringify(errorState(execution, thrown))).toContain('hunter2');
	});
});
