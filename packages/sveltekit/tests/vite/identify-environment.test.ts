import { describe, expect, test } from 'bun:test';
import { identifyBuildTarget } from '../../src/vite/identify-environment';

describe('identifyBuildTarget', () => {
	test('recognizes Vite environment names', () => {
		expect(identifyBuildTarget({ environmentName: 'client' })).toBe('unknown');
		expect(identifyBuildTarget({ environmentName: 'ssr' })).toBe('ssr');
		expect(identifyBuildTarget({ environmentName: 'worker' })).toBe('unknown');
	});

	test('uses transform ssr and config.build.ssr when the environment is unnamed', () => {
		expect(identifyBuildTarget({ ssr: true })).toBe('ssr');
		expect(identifyBuildTarget({ ssr: false })).toBe('unknown');
		expect(identifyBuildTarget({ configSsr: true })).toBe('ssr');
		expect(identifyBuildTarget({ configSsr: false })).toBe('unknown');
		expect(identifyBuildTarget({})).toBe('unknown');
	});
});
