import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createBrowserCompileId,
	isGitSha,
	normalizeExplicitCompileId,
	resolveReleaseIdentity,
} from '../src/vite/resolve-build-identity.ts';

const RELEASE_ENV_KEYS = [
	'RASPUTIN_RELEASE',
	'GITHUB_SHA',
	'CI_COMMIT_SHA',
	'VERCEL_GIT_COMMIT_SHA',
	'CF_PAGES_COMMIT_SHA',
	'COMMIT_REF',
	'SOURCE_VERSION',
];

const withClearedReleaseEnv = (run: () => void) => {
	const previous = new Map<string, string | undefined>();
	for (const key of [...RELEASE_ENV_KEYS, 'RASPUTIN_BUILD_ID']) {
		previous.set(key, process.env[key]);
		delete process.env[key];
	}
	try {
		run();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
};

describe('resolve-build-identity', () => {
	test('createBrowserCompileId is a unique b_ uuid', () => {
		const first = createBrowserCompileId();
		const second = createBrowserCompileId();
		expect(first).toMatch(/^b_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
		expect(second).toMatch(/^b_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
		expect(first).not.toBe(second);
	});

	test('Git SHAs are not compile ids', () => {
		expect(isGitSha('a39498e31207580763ebac2c752a82fdb30b133b')).toBe(true);
		expect(isGitSha('deadbeef')).toBe(true);
		expect(isGitSha('b_test_compile')).toBe(false);
		expect(normalizeExplicitCompileId('a39498e31207580763ebac2c752a82fdb30b133b')).toBe('');
		expect(normalizeExplicitCompileId('b_explicit')).toBe('b_explicit');
	});

	test('release comes from explicit or CI, never RASPUTIN_BUILD_ID', () => {
		withClearedReleaseEnv(() => {
			const emptyRoot = mkdtempSync(join(tmpdir(), 'rasputin-noid-'));
			expect(
				resolveReleaseIdentity({
					explicit: 'a39498e31207580763ebac2c752a82fdb30b133b',
					projectRoot: emptyRoot,
				}),
			).toBe('a39498e31207580763ebac2c752a82fdb30b133b');
			process.env.RASPUTIN_BUILD_ID = 'ffffffffffffffffffffffffffffffffffffffff';
			process.env.RASPUTIN_RELEASE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
			expect(resolveReleaseIdentity({ projectRoot: emptyRoot })).toBe(
				'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
			);
			delete process.env.RASPUTIN_RELEASE;
			expect(resolveReleaseIdentity({ projectRoot: emptyRoot })).toBe('');
		});
	});

	test('falls back to git HEAD in this repository', () => {
		withClearedReleaseEnv(() => {
			const sha = resolveReleaseIdentity({
				projectRoot: join(import.meta.dir, '..'),
			});
			expect(isGitSha(sha)).toBe(true);
		});
	});
});
