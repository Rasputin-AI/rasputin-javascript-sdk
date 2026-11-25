import { afterAll, describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildNodeProbe } from '../../../../scripts/build-node-probe';
import { jsonLiteralUtf8Bytes } from '../../src/execution-recorder/encode-frozen';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { createSafeSerializer } from '../../src/execution-recorder/safe-serialize';
import {
	createValueFreezer,
	FROZEN,
	isFrozenRecord,
} from '../../src/execution-recorder/value-freeze';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

const captureThrown = (
	run: (execution: ReturnType<typeof createExecutionRecorder>) => void,
	options: Parameters<typeof createExecutionRecorder>[0] = {
		enabled: true,
		alwaysCaptureValues: true,
	},
) => {
	const execution = createExecutionRecorder(options);
	let thrown: unknown;
	try {
		runScoped(execution, { kind: 'job', name: 'compact-records' }, () => run(execution));
	} catch (error) {
		thrown = error;
	}
	return { execution, thrown, state: errorState(execution, thrown) };
};

const freezeAndEncode = (value: unknown, options?: Parameters<typeof createValueFreezer>[0]) => {
	const freezer = createValueFreezer(options);
	const serializer = createSafeSerializer(options);
	const frozen = freezer.freeze(value);
	const encoded = serializer.encode(frozen.value);
	return { frozen, encoded, serialized: serializer.serialize(value) };
};

describe('compact record snapshots', () => {
	test('ordinary objects freeze as private records and encode to the same wire object', () => {
		const source = { z: 1, a: true, nested: { ok: 'yes' } };
		const { frozen, encoded, serialized } = freezeAndEncode(source);
		expect(isFrozenRecord(frozen.value)).toBe(true);
		if (isFrozenRecord(frozen.value)) {
			expect(frozen.value.keys).toEqual(['z', 'a', 'nested']);
			expect(Object.keys(frozen.value).sort()).toEqual(['keys', 'values']);
			expect(frozen.value[FROZEN]).toBe('record');
			expect(isFrozenRecord(frozen.value.values[2])).toBe(true);
		}
		expect(encoded).toEqual({ z: 1, a: true, nested: { ok: 'yes' } });
		expect(serialized).toEqual(encoded);
		expect(frozen.visitedNodes).toBe(5);
		expect(frozen.oversize).toBe(false);
	});

	test('does not keep live application objects and ignores later mutation', () => {
		const source: { n: number; child: { n: number } } = { n: 1, child: { n: 2 } };
		const { frozen, encoded } = freezeAndEncode(source);
		source.n = 99;
		source.child.n = 99;
		expect(encoded).toEqual({ n: 1, child: { n: 2 } });
		expect(frozen.value).not.toBe(source);
		expect(JSON.stringify(encoded)).not.toContain('99');
	});

	test('user fields named keys/values cannot forge the compact tag', () => {
		const source = { keys: 'user-keys', values: 'user-values' };
		const { frozen, encoded } = freezeAndEncode(source);
		expect(isFrozenRecord(frozen.value)).toBe(true);
		expect(encoded).toEqual(source);
		expect((frozen.value as { keys: string[] }).keys).toEqual(['keys', 'values']);
	});

	test('integer-like keys, reserved names, and __proto__ keep wire order and escaping', () => {
		const source = Object.create(null) as Record<string, unknown>;
		source.z = 1;
		Object.defineProperty(source, '__proto__', {
			value: { injected: true },
			enumerable: true,
			configurable: true,
			writable: true,
		});
		source['1'] = 2;
		source.__rasputin_type = 'user';
		source.a = 3;
		const { frozen, encoded } = freezeAndEncode(source);
		expect(isFrozenRecord(frozen.value)).toBe(true);
		expect(Object.keys(encoded as object)).toEqual(['1', 'z', '__rasputin_fields', 'a']);
		expect(encoded).toEqual({
			'1': 2,
			z: 1,
			__rasputin_fields: [
				{ name: '__proto__', value: { injected: true } },
				{ name: '__rasputin_type', value: 'user' },
			],
			a: 3,
		});
	});

	test('own enumerable data is kept, inherited keys are not, and accessors are marked', () => {
		const proto = { inherited: 7 };
		const source: { own: number; hidden?: string } = Object.assign(Object.create(proto), {
			own: 1,
		});
		let reads = 0;
		Object.defineProperty(source, 'hidden', {
			enumerable: true,
			configurable: true,
			get() {
				reads += 1;
				return 'should-not-read';
			},
		});
		const { encoded } = freezeAndEncode(source);
		expect(reads).toBe(0);
		expect(encoded).toMatchObject({
			own: 1,
			hidden: { __rasputin_type: 'accessor' },
		});
		expect(JSON.stringify(encoded)).not.toContain('inherited');
		expect(JSON.stringify(encoded)).not.toContain('should-not-read');
	});

	test('arrays, aliases, and ancestor cycles keep encoded form and node counts', () => {
		const shared = { id: 1 };
		const diamond = { left: shared, right: shared };
		const circular: { id: number; self?: unknown } = { id: 1 };
		circular.self = circular;
		const arrayed = [shared, { nested: [1, 2] }];
		const diamondFrozen = freezeAndEncode(diamond);
		const circularFrozen = freezeAndEncode(circular);
		const arrayFrozen = freezeAndEncode(arrayed);
		expect(diamondFrozen.encoded).toEqual({ left: { id: 1 }, right: { id: 1 } });
		expect(circularFrozen.encoded).toEqual({ id: 1, self: { __rasputin_type: 'circular' } });
		expect(arrayFrozen.encoded).toEqual([{ id: 1 }, { nested: [1, 2] }]);
		expect(Array.isArray(arrayFrozen.frozen.value)).toBe(true);
		expect(diamondFrozen.frozen.visitedNodes).toBe(5);
		expect(circularFrozen.frozen.visitedNodes).toBe(3);
	});

	test('unicode, long strings, oversized keys, and structural limits keep markers', () => {
		const long = 'é'.repeat(8);
		const { encoded: sliced, frozen: longFrozen } = freezeAndEncode(long, { maxStringLength: 3 });
		expect(sliced).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_string_length',
			__original_length: 8,
			value: 'ééé',
		});
		expect(longFrozen.visitedNodes).toBe(1);

		const many: Record<string, number> = {};
		for (let index = 0; index < 6; index++) many[`k${index}`] = index;
		const { encoded: truncatedKeys } = freezeAndEncode(many, { maxObjectKeys: 3 });
		expect(truncatedKeys).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_object_keys',
		});
		expect(Object.keys(truncatedKeys as object)).toContain('k0');
		expect(Object.keys(truncatedKeys as object)).not.toContain('k5');

		const { encoded: deep } = freezeAndEncode({ a: { b: { c: { d: 1 } } } }, { maxDepth: 2 });
		expect(deep).toEqual({ a: { b: { __rasputin_truncated: true, __reason: 'max_depth' } } });
	});

	test('byte-limit and exact-byte accounting match the encoded JSON', () => {
		const source = { hello: 'world', n: 12 };
		const serializer = createSafeSerializer();
		const frozen = createValueFreezer().freeze(source);
		const encoded = serializer.encode(frozen.value);
		const measured = serializer.serializeWithBytes(source);
		expect(measured.value).toEqual(encoded);
		expect(measured.visitedNodes).toBe(frozen.visitedNodes);
		expect(measured.bytes).toBe(jsonLiteralUtf8Bytes(encoded));
		expect(measured.bytes).toBe(Buffer.byteLength(JSON.stringify(encoded), 'utf8'));
		expect(frozen.estimatedBytes).toBeGreaterThan(0);

		const bounded = createSafeSerializer({ maxSerializedValueBytes: 20 }).serializeWithBytes({
			a: 'xxxxxxxxxxxxxxxxxxxx',
			b: 'yyyyyyyyyyyyyyyyyyyy',
		});
		expect(bounded.value).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_serialized_value_bytes',
		});
	});

	test('class instances wrap a compact record and encode class metadata', () => {
		class Box {
			ok = 1;
		}
		const { frozen, encoded } = freezeAndEncode(new Box());
		expect(frozen.value && typeof frozen.value === 'object' && FROZEN in frozen.value).toBe(true);
		expect(encoded).toMatchObject({
			ok: 1,
			__rasputin_type: 'instance',
			__rasputin_class: 'Box',
		});
	});

	test('special values stay atoms and estimates stay aligned with nested leaves', () => {
		const freezer = createValueFreezer();
		const serializer = createSafeSerializer();
		const samples: unknown[] = [
			null,
			true,
			12,
			-0,
			Number.NaN,
			undefined,
			12n,
			new Date('2020-01-02T03:04:05.000Z'),
		];
		for (const sample of samples) {
			const root = freezer.freeze(sample);
			const nested = freezer.freeze({ v: sample });
			expect(isFrozenRecord(root.value)).toBe(false);
			expect(isFrozenRecord(nested.value)).toBe(true);
			expect(nested.visitedNodes).toBe(root.visitedNodes + 1);
			expect(serializer.encode(nested.value)).toEqual({ v: serializer.encode(root.value) });
		}
	});

	test('manual and automatic captures encode compact records and discard successful evidence', () => {
		const secret = { token: 'live-secret' };
		const { execution, state } = captureThrown((execution) => {
			const inner = execution.trace(
				'src/compact.ts:inner@2:1',
				(value: { token: string }) => value,
			);
			const outer = execution.trace('src/compact.ts:outer@1:1', (value: { token: string }) => {
				inner(value);
				secret.token = 'mutated-after-capture';
				throw new Error('failed');
			});
			outer(secret);
		});
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			args: [{ token: 'live-secret' }],
		});
		expect(JSON.stringify(state?.events)).not.toContain('mutated-after-capture');
		expect(execution.getStats()).toMatchObject({
			functionCallsObserved: 2,
			functionCallsCaptured: 2,
			valuesDroppedByMemoryBudget: 0,
		});
		expect(execution.getStats().serializedValues).toBe(4);

		const clean = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		runScoped(clean, { kind: 'job', name: 'discard' }, () => {
			clean.trace('src/compact.ts:ok@1:1', (value: number) => value)(1);
		});
		expect(clean.getStats().successfulExecutionsDiscarded).toBe(1);
		expect(clean.getStats().activeEstimatedBytes).toBe(0);
	});

	test('failed conversions and reentrant freeze still encode without leaking cycles', () => {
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
		} finally {
			Map.prototype.keys = original;
		}
	});
});

describe('compact record snapshots on Node and Bun', () => {
	const probe = resolve('packages/node/tests/execution-recorder/compact-record-probe.ts');
	let nodeProbe: string | undefined;

	afterAll(async () => {
		if (!nodeProbe) return;
		try {
			await Bun.file(nodeProbe).unlink();
		} catch {
			// Temp probe leftover is harmless.
		}
	});

	test('encoded compact records match on both runtimes', () => {
		nodeProbe = buildNodeProbe(probe, join(tmpdir(), `rasputin-compact-probe-${process.pid}.mjs`));
		const runtimes = [process.execPath, 'node'];
		const scripts = [probe, nodeProbe];
		for (let index = 0; index < runtimes.length; index++) {
			const runtime = runtimes[index] as string;
			const script = scripts[index] as string;
			const result = spawnSync(runtime, [script], { encoding: 'utf8' });
			if (result.status !== 0) {
				throw new Error(`${runtime} compact probe failed: ${result.stderr || result.stdout}`);
			}
			const marker = result.stdout.indexOf('RASPUTIN_COMPACT');
			if (marker < 0) {
				throw new Error(
					`${runtime} compact probe produced no result: ${result.stderr || result.stdout}`,
				);
			}
			const parsed = JSON.parse(result.stdout.slice(marker + 'RASPUTIN_COMPACT'.length)) as {
				encoded: unknown;
				visitedNodes: number;
				estimatedBytes: number;
				isRecord: boolean;
			};
			expect(parsed.isRecord, runtime).toBe(true);
			expect(parsed.visitedNodes, runtime).toBeGreaterThan(0);
			expect(parsed.estimatedBytes, runtime).toBeGreaterThan(0);
			expect(parsed.encoded, runtime).toEqual({
				'1': { id: 1 },
				name: 'café',
				__rasputin_fields: [{ name: '__proto__', value: { injected: true } }],
				self: { __rasputin_type: 'circular' },
			});
		}
	});
});
