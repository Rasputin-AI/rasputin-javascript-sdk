import { describe, expect, test } from 'bun:test';
import { isClientEnabled } from '../../src/create-client/is-client-enabled';

const dsn = 'http://rdn_test@localhost/proj_test';
const projectApiKey = 'rp_test';

describe('isClientEnabled', () => {
	test('treats a valid DSN, project API key, and release as enabled by default', () => {
		expect(isClientEnabled({ dsn, projectApiKey, release: 'abcdef0' })).toBe(true);
	});

	test('treats enabled: false as inert even with a DSN, project API key, and release', () => {
		expect(isClientEnabled({ dsn, projectApiKey, release: 'abcdef0', enabled: false })).toBe(false);
	});

	test('treats empty, whitespace, and invalid DSNs as inert', () => {
		expect(isClientEnabled({ dsn: '', projectApiKey, release: 'abcdef0' })).toBe(false);
		expect(isClientEnabled({ dsn: '   ', projectApiKey, release: 'abcdef0' })).toBe(false);
		expect(isClientEnabled({ dsn: 'rp_secret', projectApiKey, release: 'abcdef0' })).toBe(false);
		expect(isClientEnabled({ projectApiKey, release: 'abcdef0' })).toBe(false);
	});

	test('treats empty and whitespace project API keys as inert', () => {
		expect(isClientEnabled({ dsn, projectApiKey: '', release: 'abcdef0' })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey: '   ', release: 'abcdef0' })).toBe(false);
		expect(isClientEnabled({ dsn, release: 'abcdef0' })).toBe(false);
	});

	test('treats empty, whitespace, and non-SHA releases as inert', () => {
		expect(isClientEnabled({ dsn, projectApiKey, release: '' })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release: '   ' })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release: '\t\n' })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey, release: 'v1.2.3' })).toBe(false);
		expect(isClientEnabled({ dsn, projectApiKey })).toBe(false);
	});

	test('does not treat enabled: true as enough with a blank DSN, project API key, or release', () => {
		expect(isClientEnabled({ enabled: true, dsn: '', projectApiKey, release: 'abcdef0' })).toBe(
			false,
		);
		expect(isClientEnabled({ enabled: true, dsn: '   ', projectApiKey, release: 'abcdef0' })).toBe(
			false,
		);
		expect(isClientEnabled({ enabled: true, dsn, projectApiKey: '', release: 'abcdef0' })).toBe(
			false,
		);
		expect(isClientEnabled({ enabled: true, dsn, release: '' })).toBe(false);
		expect(isClientEnabled({ enabled: true, dsn, projectApiKey, release: '   ' })).toBe(false);
	});

	test('does not activate from a privileged project API key alone', () => {
		expect(isClientEnabled({ dsn: 'rp_secret', projectApiKey, release: 'abcdef0' })).toBe(false);
	});
});
