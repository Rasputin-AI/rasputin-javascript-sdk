import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../src/derivation/canonical-json';
import { sha256Hex } from '../../src/generic/sha256-hex';

describe('sha256', () => {
	test('matches Node crypto for canonical JSON payloads', () => {
		const payload = canonicalJson({
			schema_version: 3,
			functions: [{ functionId: 'rf_a', name: 'slice' }],
		});
		expect(sha256Hex(payload)).toBe(createHash('sha256').update(payload).digest('hex'));
		expect(sha256Hex('')).toBe(createHash('sha256').update('').digest('hex'));
		expect(sha256Hex('rasputin')).toBe(createHash('sha256').update('rasputin').digest('hex'));
	});
});
