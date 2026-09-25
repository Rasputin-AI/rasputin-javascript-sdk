import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { RASPUTIN_REDACTED } from '@rasputin-ai/core';

import {
	createSafeSerializer,
	jsonLiteralUtf8Bytes,
	safeSerialize,
} from '../../src/execution-recorder/safe-serialize';

describe('safeSerialize', () => {
	test('handles unusual JavaScript values and redacts sensitive keys', () => {
		const circular: { self?: unknown } = {};
		circular.self = circular;
		const serialized = safeSerialize({
			password: 'do-not-write-this',
			count: 12n,
			error: new TypeError('broken'),
			date: new Date('2026-01-01T00:00:00.000Z'),
			map: new Map([['key', 'value']]),
			set: new Set(['value']),
			buffer: Buffer.from('hello'),
			missing: undefined,
			callback: () => {},
			symbol: Symbol('value'),
			promise: Promise.resolve('value'),
			circular,
		}) as Record<string, unknown>;

		expect(serialized.password).toBe(RASPUTIN_REDACTED);
		expect(serialized.count).toEqual({ __rasputin_type: 'bigint', value: '12' });
		expect(serialized.missing).toEqual({ __rasputin_type: 'undefined' });
		expect(serialized.circular).toEqual({ self: { __rasputin_type: 'circular' } });
		expect(JSON.stringify(serialized)).not.toContain('do-not-write-this');
	});

	test('enforces depth, collection, string, and total byte limits', () => {
		const serialized = safeSerialize(
			{
				value: { nested: { tooDeep: 'x' } },
				items: [1, 2, 3, 4],
				text: 'abcdefghij',
			},
			{ maxDepth: 2, maxArrayElements: 3, maxStringLength: 5 },
		) as Record<string, unknown>;

		expect(serialized.value).toEqual({
			nested: { __rasputin_truncated: true, __reason: 'max_depth' },
		});
		expect(serialized.items).toEqual([
			1,
			2,
			{ __rasputin_truncated: true, __reason: 'max_array_elements', __original_length: 4 },
		]);
		expect(serialized.text).toEqual({
			__rasputin_truncated: true,
			__reason: 'max_string_length',
			__original_length: 10,
			value: 'abcde',
		});

		expect(
			safeSerialize({ large: 'x'.repeat(1_000) }, { maxSerializedValueBytes: 20 }),
		).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_serialized_value_bytes',
		});
	});

	test('serializes Date at maxDepth instead of replacing it with a truncation stub', () => {
		const createdAt = new Date('2026-08-24T15:02:20.532Z');
		const serialized = safeSerialize(
			{ status: 'success', payload: [{ created_at: createdAt, name: 'wallet' }] },
			{ maxDepth: 3 },
		) as {
			payload: { created_at: unknown; name: string }[];
		};

		expect(serialized.payload[0]?.created_at).toEqual({
			__rasputin_type: 'Date',
			value: '2026-08-24T15:02:20.532Z',
		});
		expect(serialized.payload[0]?.name).toBe('wallet');
	});

	test('matches golden snapshots for primitives, special objects, and accessors', () => {
		const serializer = createSafeSerializer();
		expect(serializer.serialize(null)).toBe(null);
		expect(serializer.serialize(true)).toBe(true);
		expect(serializer.serialize(12)).toBe(12);
		expect(serializer.serialize('ok')).toBe('ok');
		expect(serializer.serialize('abcdefghij')).toBe('abcdefghij');
		expect(serializer.serialize(undefined)).toEqual({ __rasputin_type: 'undefined' });
		expect(serializer.serialize(1n)).toEqual({ __rasputin_type: 'bigint', value: '1' });
		expect(serializer.serialize(Symbol('id'))).toEqual({
			__rasputin_type: 'symbol',
			value: 'Symbol(id)',
		});
		expect(serializer.serialize(() => {})).toEqual({
			__rasputin_type: 'function',
			value: 'anonymous',
		});
		expect(serializer.serialize(Promise.resolve(1))).toEqual({ __rasputin_type: 'Promise' });
		expect(serializer.serialize(new Date('2026-01-01T00:00:00.000Z'))).toEqual({
			__rasputin_type: 'Date',
			value: '2026-01-01T00:00:00.000Z',
		});
		expect(serializer.serialize(Buffer.from('hello'))).toEqual({
			__rasputin_type: 'Buffer',
			value: { byteLength: 5, base64: Buffer.from('hello').toString('base64') },
		});

		class Wallet {
			id = 1;
		}
		expect(serializer.serialize(new Wallet())).toEqual({
			__rasputin_type: 'instance',
			__rasputin_class: 'Wallet',
			id: 1,
		});

		const accessor: { visible?: string } = {};
		Object.defineProperty(accessor, 'visible', {
			enumerable: true,
			get() {
				throw new Error('getter must not run');
			},
		});
		expect(serializer.serialize(accessor)).toEqual({
			visible: { __rasputin_type: 'accessor' },
		});
	});

	test('redacts configured keys during the first traversal', () => {
		expect(
			safeSerialize(
				{ authorization: 'Bearer secret', nested: { apiKey: 'k' } },
				{ redactKeys: ['apiKey'] },
			),
		).toEqual({
			authorization: RASPUTIN_REDACTED,
			nested: { apiKey: RASPUTIN_REDACTED },
		});
	});

	test('reports the application value nodes visited without traversing redacted values', () => {
		const result = createSafeSerializer().serializeWithBytes({
			id: 42,
			nested: [true, 'value'],
			password: { mustNotBeVisited: true },
		});

		expect(result.value).toEqual({
			id: 42,
			nested: [true, 'value'],
			password: RASPUTIN_REDACTED,
		});
		expect(result.visitedNodes).toBe(5);
		expect(result.bytes).toBeGreaterThan(0);
	});

	test('does not invoke getters and reports inspection failures', () => {
		const exploding = new Proxy(
			{},
			{
				ownKeys() {
					throw new Error('inspection failed');
				},
			},
		);
		expect(safeSerialize(exploding)).toEqual({
			__rasputin_type: 'Proxy',
		});
	});

	test('truncates strings, arrays, and objects at and over their limits', () => {
		const serializer = createSafeSerializer({
			maxStringLength: 3,
			maxArrayElements: 2,
			maxObjectKeys: 2,
		});
		expect(serializer.serialize('abc')).toBe('abc');
		expect(serializer.serialize('abcd')).toEqual({
			__rasputin_truncated: true,
			__reason: 'max_string_length',
			__original_length: 4,
			value: 'abc',
		});
		expect(serializer.serialize([1, 2])).toEqual([1, 2]);
		expect(serializer.serialize([1, 2, 3])).toEqual([
			1,
			{ __rasputin_truncated: true, __reason: 'max_array_elements', __original_length: 3 },
		]);
		expect(serializer.serialize({ a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
		expect(serializer.serialize({ a: 1, b: 2, c: 3 })).toEqual({
			a: 1,
			__rasputin_truncated: true,
			__reason: 'max_object_keys',
		});
	});

	test('matches the existing primitive representation and JSON byte length', () => {
		const serializer = createSafeSerializer();
		const named = function namedFn() {};
		const values: unknown[] = [
			null,
			true,
			false,
			0,
			-0,
			1,
			-1,
			12,
			1.5,
			-3.25,
			1e21,
			1e-7,
			Number.MAX_SAFE_INTEGER,
			Number.MIN_SAFE_INTEGER,
			Number.MAX_VALUE,
			Number.MIN_VALUE,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			Number.NaN,
			'',
			'ok',
			'wallet-12',
			'café',
			'😀',
			undefined,
			0n,
			12n,
			-99n,
			Symbol('id'),
			Symbol('wallet-12'),
			named,
			() => {},
		];

		for (const value of values) {
			const result = serializer.serializeWithBytes(value);
			const expectedValue =
				value === undefined
					? { __rasputin_type: 'undefined' }
					: typeof value === 'bigint'
						? { __rasputin_type: 'bigint', value: value.toString() }
						: typeof value === 'symbol'
							? { __rasputin_type: 'symbol', value: String(value) }
							: typeof value === 'function'
								? { __rasputin_type: 'function', value: value.name || 'anonymous' }
								: typeof value === 'number' && Number.isNaN(value)
									? { __rasputin_type: 'NaN' }
									: value === Infinity
										? { __rasputin_type: 'Infinity' }
										: value === -Infinity
											? { __rasputin_type: '-Infinity' }
											: Object.is(value, -0)
												? { __rasputin_type: '-0' }
												: value;
			expect(result.value).toEqual(expectedValue);
			expect(result.visitedNodes).toBe(1);
			expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result.value), 'utf8'));
		}
	});

	test('counts exact JSON UTF-8 bytes against JSON.stringify for every encoding class', () => {
		const serializer = createSafeSerializer({
			maxDepth: 4,
			maxArrayElements: 8,
			maxObjectKeys: 8,
			maxStringLength: 20,
			maxSerializedValueBytes: 8 * 1024,
			redactKeys: ['customToken'],
		});
		const circular: { self?: unknown; ok: number } = { ok: 1 };
		circular.self = circular;
		const getter: { visible?: string } = {};
		Object.defineProperty(getter, 'visible', {
			enumerable: true,
			get() {
				throw new Error('getter must not run');
			},
		});
		class Widget {
			id = 7;
		}

		const values: unknown[] = [
			null,
			true,
			false,
			0,
			-0,
			1,
			-12.5,
			1e21,
			1e-7,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			'',
			'ascii',
			'a"b\\c',
			'line\nbreak',
			'\u0001\u0007\u001f',
			'café',
			'😀',
			'\uD800',
			'\uD800\uDC00',
			'quotes " and \\ and \t',
			undefined,
			12n,
			Symbol('id'),
			() => {},
			new Date('2026-01-01T00:00:00.000Z'),
			Buffer.from('hello'),
			new Error('broken'),
			new Map([['key', 'value']]),
			new Set(['value', 1]),
			Promise.resolve(1),
			new Widget(),
			getter,
			circular,
			{ password: 'secret', customToken: 'tok', nested: { apiKey: 'k' } },
			{ text: 'abcdefghijklmnopqrstuvwxyz' },
			[1, 2, 3, 4, 5, 6, 7, 8, 9],
			{ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9 },
			{ value: { nested: { tooDeep: true } } },
			{ items: [1, { inner: [2, { deeper: 3 }] }] },
		];

		for (const value of values) {
			const result = serializer.serializeWithBytes(value);
			expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result.value), 'utf8'));
			expect(result.bytes).toBe(jsonLiteralUtf8Bytes(result.value));
		}
	});

	test('stops walking once the byte limit is exceeded', () => {
		const serializer = createSafeSerializer({ maxSerializedValueBytes: 40, maxDepth: 8 });
		const value = {
			items: Array.from({ length: 20 }, (_, index) => ({ index, text: 'item' })),
		};
		const unlimited = createSafeSerializer({
			maxSerializedValueBytes: 1_000_000,
			maxDepth: 8,
			maxArrayElements: 20,
			maxObjectKeys: 30,
		}).serializeWithBytes(value);
		const bounded = serializer.serializeWithBytes(value);
		const marker = bounded.value as {
			__rasputin_truncated: boolean;
			__reason: string;
			__serialized_bytes: number;
		};

		expect(marker).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_serialized_value_bytes',
		});
		expect(marker.__serialized_bytes).toBeGreaterThan(40);
		expect(marker.__serialized_bytes).toBeLessThanOrEqual(unlimited.bytes);
		expect(bounded.visitedNodes).toBeLessThan(unlimited.visitedNodes);
		expect(bounded.bytes).toBe(Buffer.byteLength(JSON.stringify(bounded.value), 'utf8'));
	});

	test('keeps a complete object prefix when the byte budget stops the walk', () => {
		const serialized = safeSerialize(
			{ first: 'aaaaaaaaaa', second: 'bbbbbbbbbb', third: 'cccccccccc' },
			{ maxSerializedValueBytes: 120, maxDepth: 4, maxObjectKeys: 30 },
		) as Record<string, unknown>;

		expect(serialized.first).toBe('aaaaaaaaaa');
		expect(serialized.second).toBeUndefined();
		expect(serialized.third).toBeUndefined();
		expect(serialized).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_serialized_value_bytes',
		});
		expect(Object.hasOwn(serialized, 'second')).toBe(false);
	});

	test('drops an object that cannot be kept whole instead of storing a partial shape', () => {
		const walletKeys = [
			'id',
			'name',
			'asset',
			'chain',
			'address',
			'created_at',
			'updated_at',
			'balance_units',
			'asset_decimals',
			'organization_id',
		] as const;
		const wallets = Array.from({ length: 12 }, (_, index) => ({
			id: `rasputin-benchmark-wallet-${index}`,
			name: `Rasputin Benchmark Wallet ${index}`,
			asset: 'USDC',
			chain: 'BASE',
			address: `0x${'0'.repeat(40)}`,
			created_at: '2026-08-24T15:02:20.532Z',
			updated_at: '2026-08-24T15:02:20.532Z',
			balance_units: `${index}000000`,
			asset_decimals: 6,
			organization_id: 'xUdVCzMiSKQBZvxzYsDHqRCH7IL5l0HG',
		}));
		const serialized = safeSerialize(wallets, {
			maxSerializedValueBytes: 2_400,
			maxDepth: 4,
			maxArrayElements: 20,
			maxObjectKeys: 30,
		}) as unknown[];

		expect(serialized.at(-1)).toEqual({
			__rasputin_truncated: true,
			__reason: 'max_serialized_value_bytes',
			__original_length: 12,
		});
		const kept = serialized.slice(0, -1) as Record<string, unknown>[];
		expect(kept.length).toBeGreaterThan(0);
		for (const wallet of kept) {
			expect(Object.keys(wallet).sort()).toEqual([...walletKeys].sort());
			expect(wallet.__rasputin_truncated).toBeUndefined();
		}
	});

	test('keeps complete array items and a trailing byte-budget marker', () => {
		const serialized = safeSerialize(
			Array.from({ length: 10 }, () => 'xxxxxxxxxxxxxxxxxxxx'),
			{
				maxSerializedValueBytes: 280,
				maxDepth: 4,
				maxArrayElements: 20,
			},
		) as unknown[];

		expect(Array.isArray(serialized)).toBe(true);
		expect(serialized.length).toBeGreaterThan(1);
		expect(serialized.at(-1)).toEqual({
			__rasputin_truncated: true,
			__reason: 'max_serialized_value_bytes',
			__original_length: 10,
		});
		expect(serialized.slice(0, -1).every((item) => item === 'xxxxxxxxxxxxxxxxxxxx')).toBe(true);
		expect(serialized.includes(undefined)).toBe(false);
	});

	test('array element cap still wins when the byte budget is high enough', () => {
		expect(
			safeSerialize(
				Array.from({ length: 25 }, (_, index) => index),
				{
					maxSerializedValueBytes: 8 * 1024,
					maxArrayElements: 20,
					maxDepth: 4,
				},
			),
		).toEqual([
			...Array.from({ length: 19 }, (_, index) => index),
			{
				__rasputin_truncated: true,
				__reason: 'max_array_elements',
				__original_length: 25,
			},
		]);
	});

	test('marks a Map when the byte budget stops before later entries', () => {
		const serialized = safeSerialize(
			new Map([
				['a', 'aaaaaaaaaa'],
				['b', 'bbbbbbbbbb'],
				['c', 'cccccccccc'],
			]),
			{ maxSerializedValueBytes: 160, maxDepth: 4, maxArrayElements: 20 },
		) as {
			__rasputin_type?: string;
			__rasputin_truncated?: boolean;
			__reason?: string;
			__original_length?: number;
			entries?: unknown[];
		};

		expect(serialized.__rasputin_type).toBe('Map');
		expect(serialized.__rasputin_truncated).toBe(true);
		expect(serialized.__reason).toBe('max_serialized_value_bytes');
		expect(serialized.__original_length).toBe(3);
		expect(serialized.entries?.length).toBeGreaterThan(0);
		expect(serialized.entries?.length).toBeLessThan(3);
	});

	test('redacts mixed-case custom keys without requiring every lookup to allocate', () => {
		expect(
			safeSerialize(
				{ APIKEY: 'x', Password: 'y', customToken: 'z', CustomToken: 'w', id: 1 },
				{ redactKeys: ['customToken'] },
			),
		).toEqual({
			APIKEY: 'x',
			Password: RASPUTIN_REDACTED,
			customToken: RASPUTIN_REDACTED,
			CustomToken: RASPUTIN_REDACTED,
			id: 1,
		});
	});

	test('keeps JSON.stringify for strings that require escaping or truncation', () => {
		const escaping = createSafeSerializer();
		const truncated = createSafeSerializer({ maxStringLength: 5 }).serializeWithBytes('abcdef');
		const escaped = 'a"b\\c\n';
		const unpaired = '\uD800';
		const escapedResult = escaping.serializeWithBytes(escaped);
		const unpairedResult = escaping.serializeWithBytes(unpaired);

		expect(escapedResult.value).toBe(escaped);
		expect(escapedResult.bytes).toBe(Buffer.byteLength(JSON.stringify(escaped), 'utf8'));
		expect(unpairedResult.value).toBe(unpaired);
		expect(unpairedResult.bytes).toBe(Buffer.byteLength(JSON.stringify(unpaired), 'utf8'));
		expect(truncated.value).toEqual({
			__rasputin_truncated: true,
			__reason: 'max_string_length',
			__original_length: 6,
			value: 'abcde',
		});
		expect(truncated.bytes).toBe(Buffer.byteLength(JSON.stringify(truncated.value), 'utf8'));
	});
});
