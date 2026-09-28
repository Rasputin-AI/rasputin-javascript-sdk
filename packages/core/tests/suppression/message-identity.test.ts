import { describe, expect, test } from 'bun:test';
import { identityNeedsMessageTemplate } from '../../src/suppression/identity-needs-message-template';
import { parameterizeMessage } from '../../src/suppression/parameterize-message';

const messageFixtures: [string, string][] = [
	['Order 123 is invalid', 'Order <int> is invalid'],
	['Order 456 exceeded credit limit', 'Order <int> exceeded credit limit'],
	['User 11111 not found', 'User <int> not found'],
	['payment failed for order abc123def456', 'payment failed for order abc123def456'],
	['connect ECONNREFUSED 127.0.0.1:5432', 'connect ECONNREFUSED <ip>:<int>'],
	[
		'Request failed: https://api.example.com/v1/users/550e8400-e29b-41d4-a716-446655440000',
		'Request failed: <url>',
	],
	[
		'traceparent=00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
		'traceparent=<traceparent>',
	],
	['active=true env=production', 'active=<bool> env=production'],
	[
		'column "email" does not exist\nSELECT * FROM users WHERE id = 42',
		'column "email" does not exist\nSELECT * FROM users WHERE id = <int>',
	],
];

describe('message identity', () => {
	test('parameterizeMessage replaces identifying tokens', () => {
		for (const [input, expected] of messageFixtures) {
			expect(parameterizeMessage(input)).toBe(expected);
		}
	});

	test('parameterizeMessage compactifies JSON bodies', () => {
		const input = `{
  "type": "validation",
  "on": "response",
  "property": "/payload/0/balance_units",
  "message": "Expected string",
  "summary": "Expected property 'payload.0.balance_units' to be string but found: 2",
  "found": { "balance_units": 2 }
}`;
		expect(parameterizeMessage(input)).toBe(
			'{"type":"validation","on":"response","property":"/payload/<int>/balance_units","message":"Expected string","summary":"Expected property \'payload.0.balance_units\' to be string but found: <int>","found":{"balance_units":<int>}}',
		);
	});

	test('identityNeedsMessageTemplate is true only for generic Error without a code', () => {
		expect(identityNeedsMessageTemplate('Error', undefined)).toBe(true);
		expect(identityNeedsMessageTemplate('Error', 'ENOENT')).toBe(false);
		expect(identityNeedsMessageTemplate('TypeError', undefined)).toBe(false);
		expect(identityNeedsMessageTemplate('ReferenceError', null)).toBe(false);
	});
});
