import { describe, expect, test } from 'bun:test';
import {
	executionTypeKey,
	isHttpClientErrorStatus,
	MAX_EXECUTION_TYPE_KEY_LENGTH,
} from '../../src/execution-recorder/execution-identity';

describe('executionTypeKey', () => {
	test('builds HTTP keys from method and route template', () => {
		expect(
			executionTypeKey({
				kind: 'http',
				request: { method: 'get', route: '/users/:id' },
			}),
		).toBe('http:GET:/users/:id');
	});

	test('uses the framework route string as-is', () => {
		expect(
			executionTypeKey({
				kind: 'http',
				request: { method: 'GET', route: '/users/[id]' },
			}),
		).toBe('http:GET:/users/[id]');
	});

	test('rejects incomplete HTTP identity and raw URLs', () => {
		expect(executionTypeKey({ kind: 'http', request: { method: 'GET' } })).toBeUndefined();
		expect(executionTypeKey({ kind: 'http', request: { route: '/users/:id' } })).toBeUndefined();
		expect(
			executionTypeKey({
				kind: 'http',
				request: { method: 'GET', route: '/users/:id?x=1' },
			}),
		).toBeUndefined();
		expect(
			executionTypeKey({
				kind: 'http',
				request: { method: 'GET', route: 'https://example.com/users' },
			}),
		).toBeUndefined();
	});

	test('requires a name for jobs and custom work', () => {
		expect(executionTypeKey({ kind: 'job', name: 'sync-invoices' })).toBe('job:sync-invoices');
		expect(executionTypeKey({ kind: 'custom', name: ' nightly ' })).toBe('custom:nightly');
		expect(executionTypeKey({ kind: 'job' })).toBeUndefined();
		expect(executionTypeKey({ kind: 'scheduled', name: '   ' })).toBeUndefined();
	});

	test('does not key browser kinds', () => {
		expect(executionTypeKey({ kind: 'interaction', name: 'click' })).toBeUndefined();
		expect(executionTypeKey({ kind: 'detached' })).toBeUndefined();
	});

	test('rejects over-long keys instead of truncating', () => {
		const route = `/${'a'.repeat(MAX_EXECUTION_TYPE_KEY_LENGTH)}`;
		expect(
			executionTypeKey({
				kind: 'http',
				request: { method: 'GET', route },
			}),
		).toBeUndefined();
	});
});

describe('isHttpClientErrorStatus', () => {
	test('is true only for 400-499', () => {
		expect(isHttpClientErrorStatus(400)).toBeTrue();
		expect(isHttpClientErrorStatus(499)).toBeTrue();
		expect(isHttpClientErrorStatus(399)).toBeFalse();
		expect(isHttpClientErrorStatus(500)).toBeFalse();
		expect(isHttpClientErrorStatus(undefined)).toBeFalse();
	});
});
