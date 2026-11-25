import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { RecorderMemoryBudget } from '../../src/execution-recorder/recorder-memory-budget';
import { createSafeSerializer } from '../../src/execution-recorder/safe-serialize';
import { createValueFreezer } from '../../src/execution-recorder/value-freeze';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

const NODE = 24;
const omitted = { __rasputin_type: 'omitted', __reason: 'process_memory_budget' } as const;
const stringEstimate = (value: string) => NODE + 2 + Buffer.byteLength(value, 'utf8');
const encodeFrozen = (frozen: { value: unknown }) => createSafeSerializer().encode(frozen.value);

const captureThrown = (
	options: Parameters<typeof createExecutionRecorder>[0],
	run: (execution: ReturnType<typeof createExecutionRecorder>) => void,
) => {
	const execution = createExecutionRecorder(options);
	let thrown: unknown;
	try {
		runScoped(execution, { kind: 'job', name: 'value-capture' }, () => run(execution));
	} catch (error) {
		thrown = error;
	}
	return { execution, state: errorState(execution, thrown) };
};

describe('per-value capture', () => {
	test('root primitives match nested leaf estimates, counters, and encoded form', () => {
		const freezer = createValueFreezer();
		const serializer = createSafeSerializer();
		const named = function namedFn() {};
		const values: Array<{ raw: unknown; encoded: unknown; bytes: number }> = [
			{ raw: null, encoded: null, bytes: 4 },
			{ raw: true, encoded: true, bytes: 4 },
			{ raw: false, encoded: false, bytes: 5 },
			{ raw: 0, encoded: 0, bytes: NODE + 1 },
			{ raw: 12, encoded: 12, bytes: NODE + 2 },
			{ raw: 1.5, encoded: 1.5, bytes: NODE + String(1.5).length },
			{ raw: -0, encoded: { __rasputin_type: '-0' }, bytes: NODE + 16 },
			{ raw: Number.NaN, encoded: { __rasputin_type: 'NaN' }, bytes: NODE + 16 },
			{ raw: Number.POSITIVE_INFINITY, encoded: { __rasputin_type: 'Infinity' }, bytes: NODE + 16 },
			{
				raw: Number.NEGATIVE_INFINITY,
				encoded: { __rasputin_type: '-Infinity' },
				bytes: NODE + 16,
			},
			{ raw: '', encoded: '', bytes: stringEstimate('') },
			{ raw: 'ok', encoded: 'ok', bytes: stringEstimate('ok') },
			{ raw: 'café', encoded: 'café', bytes: stringEstimate('café') },
			{ raw: '😀', encoded: '😀', bytes: stringEstimate('😀') },
			{ raw: undefined, encoded: { __rasputin_type: 'undefined' }, bytes: NODE + 16 },
			{
				raw: 12n,
				encoded: { __rasputin_type: 'bigint', value: '12' },
				bytes: NODE + stringEstimate('12'),
			},
			{
				raw: Symbol('id'),
				encoded: { __rasputin_type: 'symbol', value: 'Symbol(id)' },
				bytes: NODE + stringEstimate('Symbol(id)'),
			},
			{
				raw: named,
				encoded: { __rasputin_type: 'function', value: 'namedFn' },
				bytes: NODE + stringEstimate('namedFn'),
			},
		];

		for (const sample of values) {
			const root = freezer.freeze(sample.raw);
			const nested = freezer.freeze([sample.raw]);
			expect(root.visitedNodes, String(sample.encoded)).toBe(1);
			expect(root.estimatedBytes, String(sample.encoded)).toBe(sample.bytes);
			expect(root.oversize).toBe(false);
			expect(nested.visitedNodes).toBe(2);
			expect(nested.estimatedBytes).toBe(2 + sample.bytes);
			expect(serializer.encode(root.value)).toEqual(sample.encoded);
			expect(serializer.serialize(sample.raw)).toEqual(sample.encoded);
		}
	});

	test('does not reuse freeze snapshots that a retained capture could still hold', () => {
		const freezer = createValueFreezer({ maxStringLength: 4 });
		const first = freezer.freeze('abcdef');
		const second = freezer.freeze('ghijkl');
		expect(first).not.toBe(second);
		expect(first.value).not.toBe(second.value);
		if (typeof first.value === 'object' && first.value !== null) {
			(first.value as { value?: string }).value = 'mutated';
		}
		expect(encodeFrozen(second)).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_string_length',
			value: 'ghij',
		});
	});

	test('keeps strings at the length limit and truncates the next character', () => {
		const freezer = createValueFreezer({ maxStringLength: 3 });
		const kept = freezer.freeze('abc');
		const over = freezer.freeze('abcd');
		expect(kept.value).toBe('abc');
		expect(kept.visitedNodes).toBe(1);
		expect(kept.estimatedBytes).toBe(stringEstimate('abc'));
		expect(over.visitedNodes).toBe(1);
		expect(over.estimatedBytes).toBe(NODE + stringEstimate('abc') + 48);
		expect(encodeFrozen(over)).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_string_length',
			__original_length: 4,
			value: 'abc',
		});
	});

	test('marks a primitive oversize without changing its captured form', () => {
		const freezer = createValueFreezer({ maxSerializedValueBytes: 10, maxStringLength: 500 });
		const frozen = freezer.freeze('hello');
		expect(frozen.value).toBe('hello');
		expect(frozen.oversize).toBe(true);
		expect(frozen.estimatedBytes).toBe(stringEstimate('hello'));
		expect(
			createSafeSerializer({ maxSerializedValueBytes: 10 }).serialize('hello world'),
		).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_serialized_value_bytes',
		});
	});

	test('records special numbers, unicode, and undefined through the execution recorder', () => {
		const { execution, state } = captureThrown(
			{ enabled: true, alwaysCaptureValues: true },
			(execution) => {
				const fail = execution.trace(
					'src/values.ts:fail@1:1',
					(_n: number, _s: string, _u: undefined, _z: number) => {
						throw new Error('failed');
					},
				);
				fail(Number.NaN, 'café😀', undefined, -0);
			},
		);
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			args: [
				{ __rasputin_type: 'NaN' },
				'café😀',
				{ __rasputin_type: 'undefined' },
				{ __rasputin_type: '-0' },
			],
		});
		const argBytes = NODE + 16 + stringEstimate('café😀') + (NODE + 16) + (NODE + 16);
		expect(execution.getStats()).toMatchObject({
			serializedValues: 5,
			valuesDroppedByMemoryBudget: 0,
		});
		expect(execution.getStats().serializedValueNodes).toBeGreaterThanOrEqual(5);
		expect(execution.getStats().serializedValueBytes).toBeGreaterThan(argBytes);
	});

	test('root primitive freeze returns the baseline fallback when leaf conversion throws', () => {
		const original = BigInt.prototype.toString;
		BigInt.prototype.toString = function throwingToString() {
			throw new Error('leaf-conversion-failed');
		};
		try {
			const frozen = createValueFreezer().freeze(1n);
			expect(frozen.estimatedBytes).toBe(NODE + 16);
			expect(frozen.visitedNodes).toBe(1);
			expect(frozen.oversize).toBe(false);
			expect(encodeFrozen(frozen)).toEqual({ __rasputin_type: 'unserializable' });
			expect(createSafeSerializer().serialize(1n)).toEqual({ __rasputin_type: 'unserializable' });
			expect(createSafeSerializer().serializeWithBytes(1n)).toMatchObject({
				value: { __rasputin_type: 'unserializable' },
				visitedNodes: 1,
			});
		} finally {
			BigInt.prototype.toString = original;
		}
	});

	test('counts a throwing primitive argument and the application error', () => {
		const original = BigInt.prototype.toString;
		BigInt.prototype.toString = function throwingToString() {
			throw new Error('leaf-conversion-failed');
		};
		try {
			const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
			const scope = execution.createScope({ kind: 'job', name: 'throwing-leaf' });
			const appError = new Error('application-error');
			appError.stack = 'fixed-application-stack';
			const fail = execution.trace('src/fidelity.ts:fail@1:1', (_argument: bigint) => {
				throw appError;
			});
			let thrown: unknown;
			try {
				scope.run(() => fail(1n));
			} catch (error) {
				thrown = error;
			} finally {
				scope.finish();
			}
			const state = execution.getErrorState(scope.observeError(thrown));
			expect(thrown).toBe(appError);
			expect(state?.events[0]).toMatchObject({
				type: 'function_enter',
				args: [{ __rasputin_type: 'unserializable' }],
			});
			expect(execution.getStats()).toMatchObject({
				serializedValues: 2,
				serializedValueBytes: 219,
				valuesDroppedByMemoryBudget: 0,
			});
		} finally {
			BigInt.prototype.toString = original;
		}
	});
});

describe('memory-budget admission', () => {
	test('skips freeze for released and degraded allocations and still counts the drop', () => {
		const budget = new RecorderMemoryBudget(64 * 1024, 16 * 1024);
		const released = budget.startExecution();
		budget.release(released);
		let freezeCalls = 0;
		const freeze = (value: unknown) => {
			freezeCalls += 1;
			return { value, estimatedBytes: 4 };
		};
		expect(budget.captureValue(released, true, freeze)).toEqual(omitted);
		expect(freezeCalls).toBe(0);

		const degraded = budget.startExecution();
		expect(budget.captureValue(degraded, true, freeze)).toEqual(true);
		expect(freezeCalls).toBe(1);
		degraded.mode = 'structure-only';
		expect(budget.captureValue(degraded, false, freeze)).toEqual(omitted);
		expect(freezeCalls).toBe(1);
		expect(budget.getStats().valuesDroppedByMemoryBudget).toBe(2);
	});

	test('keeps the conservative pre-admission check for primitives', () => {
		const budget = new RecorderMemoryBudget(1_044, 16);
		const allocation = budget.startExecution();
		let freezeCalls = 0;
		const result = budget.captureValue(allocation, true, (value) => {
			freezeCalls += 1;
			return { value, estimatedBytes: 4 };
		});
		expect(allocation.estimatedBytes).toBe(1_024);
		expect(freezeCalls).toBe(0);
		expect(result).toEqual(omitted);
		expect(allocation.mode).toBe('structure-only');
		expect(budget.getStats()).toMatchObject({
			memoryPressureExecutions: 1,
			memoryPressureDegradations: 1,
			valuesDroppedByMemoryBudget: 1,
		});
	});

	test('counts freeze work when reservation fails after admission', () => {
		const budget = new RecorderMemoryBudget(1_074, 16);
		const allocation = budget.startExecution();
		const freezer = createValueFreezer({ maxSerializedValueBytes: 16 });
		const counted = { serializedValues: 0, serializedValueNodes: 0, serializedValueBytes: 0 };
		const result = budget.captureValue(allocation, 'hello', (value) => {
			const frozen = freezer.freeze(value);
			counted.serializedValues += 1;
			counted.serializedValueNodes += frozen.visitedNodes;
			counted.serializedValueBytes += frozen.estimatedBytes;
			return frozen;
		});
		expect(counted).toEqual({
			serializedValues: 1,
			serializedValueNodes: 1,
			serializedValueBytes: stringEstimate('hello'),
		});
		expect(result).toEqual(omitted);
		expect(allocation.valuesDropped).toBe(1);
		expect(allocation.mode).toBe('structure-only');
	});

	test('omits args under recorder memory pressure without counting them as serialized values', () => {
		const { execution, state } = captureThrown(
			{ enabled: true, alwaysCaptureValues: true, maxActiveMemoryBytes: 3_000 },
			(execution) => {
				const fail = execution.trace('src/budget.ts:fail@1:1', (_value: string) => {
					throw new Error('failed');
				});
				fail('x'.repeat(1_000));
			},
		);
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			args: [omitted],
		});
		expect(state?.capture).toMatchObject({
			completeness: 'partial',
			reason: 'process_memory_budget',
			valuesDropped: 1,
		});
		expect(execution.getStats().serializedValues).toBe(1);
		expect(execution.getStats().valuesDroppedByMemoryBudget).toBe(1);
	});

	test('does not freeze or increment serialized values when a released recording would drop', () => {
		const budget = new RecorderMemoryBudget(8_192, 16);
		const allocation = budget.startExecution();
		budget.release(allocation);
		let freezeCalls = 0;
		budget.captureValue(allocation, { payload: 'x'.repeat(40) }, (value) => {
			freezeCalls += 1;
			return { value, estimatedBytes: 80 };
		});
		expect(freezeCalls).toBe(0);
	});

	test('isolates a freeze exception from the captured value', () => {
		const budget = new RecorderMemoryBudget(64 * 1024, 16 * 1024);
		const allocation = budget.startExecution();
		expect(() =>
			budget.captureValue(allocation, { ok: true }, () => {
				throw new Error('freeze-failed');
			}),
		).toThrow('freeze-failed');

		const { state } = captureThrown({ enabled: true, alwaysCaptureValues: true }, (execution) => {
			const fail = execution.trace('src/isolate.ts:fail@1:1', () => {
				throw new Error('app-error');
			});
			fail();
		});
		expect(state?.events.some((event) => event.type === 'function_throw')).toBe(true);
	});
});

describe('cycle detection', () => {
	test('sibling aliases are copied and ancestor cycles are marked circular', () => {
		const shared = { id: 1 };
		const diamond = { left: shared, right: shared };
		const circular: { id: number; self?: unknown } = { id: 1 };
		circular.self = circular;
		const serializer = createSafeSerializer();
		expect(serializer.serialize(diamond)).toEqual({
			left: { id: 1 },
			right: { id: 1 },
		});
		expect(serializer.serialize(circular)).toEqual({
			id: 1,
			self: { __rasputin_type: 'circular' },
		});
	});

	test('removes an object from the path after truncation so a sibling is not circular', () => {
		const shared = { text: 'aaaaaaaaaa' };
		const frozen = createValueFreezer({
			maxSerializedValueBytes: 80,
			maxDepth: 4,
			maxObjectKeys: 30,
		}).freeze({ first: shared, second: shared });
		const encoded = createSafeSerializer({
			maxSerializedValueBytes: 80,
			maxDepth: 4,
			maxObjectKeys: 30,
		}).encode(frozen.value);
		expect(JSON.stringify(encoded)).not.toContain('circular');
	});

	test('removes an object from the path after an inner exception so a sibling is not circular', () => {
		const map = new Map([['k', 1]]);
		let failOnce = true;
		const original = Map.prototype.keys;
		Map.prototype.keys = function keys(this: Map<unknown, unknown>) {
			if (failOnce && this === map) {
				failOnce = false;
				throw new Error('keys-failed');
			}
			return original.call(this);
		};
		try {
			const encoded = createSafeSerializer().serialize({ first: map, second: map }) as {
				first?: { __rasputin_type?: string };
				second?: { __rasputin_type?: string };
			};
			expect(encoded.first?.__rasputin_type).toBe('unserializable');
			expect(encoded.second?.__rasputin_type).toBe('Map');
			expect(JSON.stringify(encoded)).not.toContain('circular');
		} finally {
			Map.prototype.keys = original;
		}
	});

	test('reentrant freeze uses a separate path and does not clear the outer cycle set', () => {
		const freezer = createValueFreezer();
		const outer: { name: string; self?: unknown } = { name: 'outer' };
		outer.self = outer;
		const inner = { name: 'inner', outer };
		let nested: unknown;
		const originalAdd = Set.prototype.add;
		Set.prototype.add = function add<T>(this: Set<T>, value: T) {
			if (value === outer) nested = freezer.freeze(inner).value;
			return originalAdd.call(this, value);
		};
		try {
			const encoded = createSafeSerializer().encode(freezer.freeze(outer).value);
			expect(encoded).toEqual({
				name: 'outer',
				self: { __rasputin_type: 'circular' },
			});
			expect(createSafeSerializer().encode(nested)).toEqual({
				name: 'inner',
				outer: {
					name: 'outer',
					self: { __rasputin_type: 'circular' },
				},
			});
		} finally {
			Set.prototype.add = originalAdd;
		}
	});

	test('clears a leaked ancestor after freeze so the next capture is not circular', () => {
		const freezer = createValueFreezer();
		const value = { id: 1 };
		const originalDelete = Set.prototype.delete;
		Set.prototype.delete = function deleteValue<T>(this: Set<T>, key: T) {
			if (key === value) return false;
			return originalDelete.call(this, key);
		};
		try {
			freezer.freeze(value);
		} finally {
			Set.prototype.delete = originalDelete;
		}
		expect(createSafeSerializer().encode(freezer.freeze(value).value)).toEqual({ id: 1 });
	});

	test('does not clear an already empty cycle set after a completed object freeze', () => {
		const freezer = createValueFreezer();
		let clears = 0;
		const originalClear = Set.prototype.clear;
		Set.prototype.clear = function clear(this: Set<unknown>) {
			clears += 1;
			return originalClear.call(this);
		};
		try {
			freezer.freeze({ a: 1, b: true });
			expect(clears).toBe(0);
		} finally {
			Set.prototype.clear = originalClear;
		}
	});

	test('a reentrant primitive freeze does not drop the outer freezing flag', () => {
		const freezer = createValueFreezer();
		const outer: { name: string; self?: unknown } = { name: 'outer' };
		outer.self = outer;
		const originalAdd = Set.prototype.add;
		Set.prototype.add = function add<T>(this: Set<T>, value: T) {
			if (value === outer) freezer.freeze(true);
			return originalAdd.call(this, value);
		};
		try {
			expect(createSafeSerializer().encode(freezer.freeze(outer).value)).toEqual({
				name: 'outer',
				self: { __rasputin_type: 'circular' },
			});
		} finally {
			Set.prototype.add = originalAdd;
		}
	});
});
