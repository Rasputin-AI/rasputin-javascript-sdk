import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { createSafeSerializer, safeSerialize } from '../safe-serialize';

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

		expect(serialized.password).toBe('[RASPUTIN_REDACTED]');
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
		expect(serializer.serialize(new Wallet())).toEqual({ __rasputin_type: 'Wallet', id: 1 });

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
			authorization: '[RASPUTIN_REDACTED]',
			nested: { apiKey: '[RASPUTIN_REDACTED]' },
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
			password: '[RASPUTIN_REDACTED]',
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
			__rasputin_type: 'unserializable',
			value: 'inspection failed',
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
			__original_length: 3,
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
								: value;
			expect(result.value).toEqual(expectedValue);
			expect(result.visitedNodes).toBe(1);
			expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result.value), 'utf8'));
		}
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
