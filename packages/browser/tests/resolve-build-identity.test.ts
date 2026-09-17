import { describe, expect, test } from 'bun:test';
import {
	createBrowserCompileId,
	isGitSha,
	normalizeExplicitCompileId,
} from '../src/vite/resolve-build-identity.ts';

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
});
