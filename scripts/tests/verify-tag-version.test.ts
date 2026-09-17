import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectTagVersionErrors, parseSdkTag } from '../verify-tag-version';

const coreVersion = JSON.parse(
	readFileSync(join(import.meta.dir, '../../packages/core/package.json'), 'utf8'),
) as { version: string };

describe('verify-tag-version', () => {
	test('parseSdkTag accepts sdk-vX.Y.Z', () => {
		expect(parseSdkTag('sdk-v0.1.0')).toBe('0.1.0');
		expect(parseSdkTag('refs/tags/sdk-v1.2.3')).toBe('1.2.3');
	});

	test('parseSdkTag accepts prerelease tags', () => {
		expect(parseSdkTag('sdk-v0.8.0-beta.3')).toBe('0.8.0-beta.3');
		expect(parseSdkTag('refs/tags/sdk-v1.2.3-rc.1')).toBe('1.2.3-rc.1');
	});

	test('parseSdkTag rejects other tags', () => {
		expect(parseSdkTag('v0.1.0')).toBeNull();
		expect(parseSdkTag('sdk-v0.1')).toBeNull();
		expect(parseSdkTag('sdk-v0.1.0-beta')).toBeNull();
	});

	test('collectTagVersionErrors passes for current package version', () => {
		expect(collectTagVersionErrors(`sdk-v${coreVersion.version}`)).toEqual([]);
	});
	test('collectTagVersionErrors fails when tag version mismatches', () => {
		const errors = collectTagVersionErrors('sdk-v9.9.9');
		expect(errors.length).toBeGreaterThan(0);
		expect(errors.some((error) => error.includes('@rasputin-ai/core'))).toBe(true);
	});
});
