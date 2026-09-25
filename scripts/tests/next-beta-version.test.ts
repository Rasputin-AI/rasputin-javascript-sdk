import { describe, expect, test } from 'bun:test';
import { nextBetaVersion } from '../next-beta-version';

describe('nextBetaVersion', () => {
	test('starts the next patch at beta.1', () => {
		expect(nextBetaVersion('0.7.1')).toBe('0.7.2-beta.1');
		expect(nextBetaVersion('0.7.1', ['0.7.1', '0.6.0'])).toBe('0.7.2-beta.1');
	});

	test('skips betas already on npm for that patch', () => {
		expect(nextBetaVersion('0.7.1', ['0.7.2-beta.1'])).toBe('0.7.2-beta.2');
		expect(nextBetaVersion('0.7.1', ['0.7.2-beta.1', '0.7.2-beta.3'])).toBe('0.7.2-beta.4');
	});

	test('increments when the working tree is already a beta', () => {
		expect(nextBetaVersion('0.7.2-beta.1')).toBe('0.7.2-beta.2');
		expect(nextBetaVersion('0.7.2-beta.1', ['0.7.2-beta.4'])).toBe('0.7.2-beta.5');
	});

	test('ignores betas from other version series', () => {
		expect(nextBetaVersion('0.7.1', ['0.8.0-beta.9', '0.7.3-beta.2'])).toBe('0.7.2-beta.1');
	});

	test('rejects versions the SDK does not ship', () => {
		expect(() => nextBetaVersion('0.7.1-beta')).toThrow('invalid semver');
		expect(() => nextBetaVersion('1.0')).toThrow('invalid semver');
	});
});
