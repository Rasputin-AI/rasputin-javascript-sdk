import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { safeSerialize } from '../safe-serialize';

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
});
