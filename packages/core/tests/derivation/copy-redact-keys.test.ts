import { describe, expect, test } from 'bun:test';
import { copyRedactKeys } from '../../src/derivation/copy-redact-keys';

describe('copyRedactKeys', () => {
	test('copies non-empty keys without folding', () => {
		const original = ['customerEmail', 'SSN'];
		const copied = copyRedactKeys(original);
		expect(copied).toEqual(['customerEmail', 'SSN']);
		expect(copied).not.toBe(original);
		original.push('later');
		expect(copied).toEqual(['customerEmail', 'SSN']);
	});

	test('omits empty configuration', () => {
		expect(copyRedactKeys(undefined)).toBeUndefined();
		expect(copyRedactKeys([])).toBeUndefined();
		expect(copyRedactKeys(['', ''])).toBeUndefined();
	});

	test('does not drop oversized policies', () => {
		const keys = Array.from({ length: 80 }, (_, index) => `key${index}`);
		expect(copyRedactKeys(keys)).toEqual(keys);
		expect(copyRedactKeys(['x'.repeat(200)])).toEqual(['x'.repeat(200)]);
	});
});
