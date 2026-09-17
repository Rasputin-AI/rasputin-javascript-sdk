import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
	resetRepoRootSetupWarnings,
	warnIfSuspiciousRepoRoot,
} from '../../src/repo-root/warn-repo-root-setup';

describe('warn-repo-root-setup', () => {
	beforeEach(() => {
		resetRepoRootSetupWarnings();
	});

	afterEach(() => {
		resetRepoRootSetupWarnings();
	});

	test('warns once when repoRoot looks like build output', () => {
		const warns: string[] = [];
		const warnSpy = spyOn(console, 'warn').mockImplementation((message: string) => {
			warns.push(String(message));
		});

		try {
			warnIfSuspiciousRepoRoot('/app/src');
			warnIfSuspiciousRepoRoot('/app/dist');
			warnIfSuspiciousRepoRoot('/app/build');
			expect(warns).toHaveLength(1);
			expect(warns[0]).toContain('this looks like a build folder, not your project');
			expect(warns[0]).toContain('/app/dist');
		} finally {
			warnSpy.mockRestore();
		}
	});

	test('flags dist, build, out, .next, and coverage path segments', () => {
		const warns: string[] = [];
		const warnSpy = spyOn(console, 'warn').mockImplementation((message: string) => {
			warns.push(String(message));
		});

		try {
			for (const root of [
				'/app/dist',
				'/app/apps/api/build',
				'C:\\app\\out',
				'/app/.next',
				'/var/coverage',
			]) {
				resetRepoRootSetupWarnings();
				warns.length = 0;
				warnIfSuspiciousRepoRoot(root);
				expect(warns).toHaveLength(1);
			}

			resetRepoRootSetupWarnings();
			warns.length = 0;
			warnIfSuspiciousRepoRoot('/app');
			warnIfSuspiciousRepoRoot('/app/src');
			warnIfSuspiciousRepoRoot('/app/apps/api');
			expect(warns).toHaveLength(0);
		} finally {
			warnSpy.mockRestore();
		}
	});
});
