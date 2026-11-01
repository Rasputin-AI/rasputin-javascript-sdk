import { describe, expect, test } from 'bun:test';
import { isClientEnabled } from '../../src/create-client/is-client-enabled';

const dsn = 'http://rdn_test@localhost/proj_test';
const projectApiKey = 'rp_test';
const release = 'abcdef0';
const environment = 'local';

describe('isClientEnabled', () => {
	test('treats a valid DSN, project API key, release, and environment as enabled by default', () => {
		expect(isClientEnabled({ dsn, projectApiKey, release, environment })).toBe(true);
	});

	test('treats enabled: false as inert even with a DSN, project API key, release, and environment', () => {
		expect(isClientEnabled({ dsn, projectApiKey, release, environment, enabled: false })).toBe(
			false,
		);
	});

	test('treats empty, whitespace, and invalid DSNs as inert', () => {
		expect(isClientEnabled({ dsn: '', projectApiKey, release, environment })).toBe(false);
		expect(isClientEnabled({ dsn: '   ', projectApiKey, release, environment })).toBe(false);
		expect(isClientEnabled({ dsn: 'rp_secret', projectApiKey, release, environment })).toBe(false);
		expect(isClientEnabled({ projectApiKey, release, environment })).toBe(false);
	});

	test('treats empty and whitespace project API keys as inert', () => {
		expect(isClientEnabled({ dsn, projectApiKey: '', release, environment })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey: '   ', release, environment })).toBe(false);
		expect(isClientEnabled({ dsn, release, environment })).toBe(false);
	});

	test('treats empty, whitespace, and non-SHA releases as inert', () => {
		expect(isClientEnabled({ dsn, projectApiKey, release: '', environment })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release: '   ', environment })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release: '\t\n', environment })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release: 'v1.2.3', environment })).toBe(false);
	});

	test('treats missing and invalid environments as inert', () => {
		expect(isClientEnabled({ dsn, projectApiKey, release, environment: undefined })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release, environment: null })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release, environment: '' })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release, environment: '   ' })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release, environment: 'development' })).toBe(
			false,
		);
		expect(isClientEnabled({ dsn, projectApiKey, release, environment: 'test' })).toBe(false);
	});

	test('does not treat enabled: true as enough with a blank DSN, project API key, release, or environment', () => {
		expect(isClientEnabled({ enabled: true, dsn: '', projectApiKey, release, environment })).toBe(
			false,
		);
		expect(
			isClientEnabled({ enabled: true, dsn: '   ', projectApiKey, release, environment }),
		).toBe(false);
		expect(isClientEnabled({ enabled: true, dsn, projectApiKey: '', release, environment })).toBe(
			false,
		);
		expect(isClientEnabled({ enabled: true, dsn, release: '', environment })).toBe(false);
		expect(
			isClientEnabled({ enabled: true, dsn, projectApiKey, release: '   ', environment }),
		).toBe(false);
		expect(isClientEnabled({ enabled: true, dsn, projectApiKey, release, environment: '' })).toBe(
			false,
		);
	});

	test('does not activate from a privileged project API key alone', () => {
		expect(isClientEnabled({ dsn: 'rp_secret', projectApiKey, release, environment })).toBe(false);
	});
});
