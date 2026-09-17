import { describe, expect, test } from 'bun:test';
import {
	isRasputinTaggedValue,
	RASPUTIN_WIRE_TAG,
	rasputinRedacted,
	rasputinUnknown,
} from '../../src/derivation/rasputin-wire-tag';

describe('rasputin-wire-tag', () => {
	test('JSON form is legal for PostgreSQL jsonb', () => {
		expect(JSON.stringify(rasputinRedacted())).not.toContain('\\u0000');
		expect(JSON.stringify(rasputinUnknown())).not.toContain('\\u0000');
		expect(RASPUTIN_WIRE_TAG.includes('\u0000')).toBe(false);
	});

	test('recognizes tagged holes', () => {
		expect(isRasputinTaggedValue(rasputinRedacted())).toBe(true);
		expect(isRasputinTaggedValue(['\u0000rasputin', 'redacted'])).toBe(false);
		expect(isRasputinTaggedValue([RASPUTIN_WIRE_TAG, 'not-a-kind'])).toBe(false);
	});
});
