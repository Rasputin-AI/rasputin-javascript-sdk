import { describe, expect, test } from 'bun:test';
import { compileRedactKeys, keyIsRedacted } from '../../src/execution-recorder/redact-keys';

describe('redactKeys', () => {
	test('custom keys match after case and separator folding', () => {
		const keys = compileRedactKeys(['customer_email', 'employeeId']);
		expect(keyIsRedacted('customer_email', keys)).toBe(true);
		expect(keyIsRedacted('CUSTOMER_EMAIL', keys)).toBe(true);
		expect(keyIsRedacted('CustomerEmail', keys)).toBe(true);
		expect(keyIsRedacted('employee_id', keys)).toBe(true);
		expect(keyIsRedacted('safe', keys)).toBe(false);
	});

	test('custom keys match digit suffixes after folding', () => {
		const keys = compileRedactKeys(['customerEmail']);
		expect(keyIsRedacted('customerEmail2', keys)).toBe(true);
		expect(keyIsRedacted('CUSTOMER_EMAIL_1', keys)).toBe(true);
		expect(keyIsRedacted('customerName', keys)).toBe(false);
	});
});
