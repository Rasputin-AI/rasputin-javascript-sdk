import { describe, expect, test } from 'bun:test';
import { isClientEnabled } from './is-client-enabled';

describe('isClientEnabled', () => {
	test('treats a present API key and release as enabled by default', () => {
		expect(isClientEnabled({ projectApiKey: 'rp_test', release: 'abcdef0' })).toBe(true);
	});

	test('treats enabled: false as inert even with a key and release', () => {
		expect(isClientEnabled({ projectApiKey: 'rp_test', release: 'abcdef0', enabled: false })).toBe(
			false,
		);
	});

	test('treats empty and whitespace API keys as inert', () => {
		expect(isClientEnabled({ projectApiKey: '', release: 'abcdef0' })).toBe(false);
		expect(isClientEnabled({ projectApiKey: '   ', release: 'abcdef0' })).toBe(false);
		expect(isClientEnabled({ projectApiKey: '\t\n', release: 'abcdef0' })).toBe(false);
	});

	test('treats empty and whitespace releases as inert', () => {
		expect(isClientEnabled({ projectApiKey: 'rp_test', release: '' })).toBe(false);
		expect(isClientEnabled({ projectApiKey: 'rp_test', release: '   ' })).toBe(false);
		expect(isClientEnabled({ projectApiKey: 'rp_test', release: '\t\n' })).toBe(false);
		expect(isClientEnabled({ projectApiKey: 'rp_test' })).toBe(false);
	});

	test('does not treat enabled: true as enough with a blank key or release', () => {
		expect(isClientEnabled({ enabled: true, projectApiKey: '', release: 'abcdef0' })).toBe(false);
		expect(isClientEnabled({ enabled: true, projectApiKey: '   ', release: 'abcdef0' })).toBe(
			false,
		);
		expect(isClientEnabled({ enabled: true, projectApiKey: 'rp_test', release: '' })).toBe(false);
		expect(isClientEnabled({ enabled: true, projectApiKey: 'rp_test', release: '   ' })).toBe(
			false,
		);
	});
});
