import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveRepoRoot } from '../../src/repo-root/resolve-repo-root';

describe('resolveRepoRoot', () => {
	const roots: string[] = [];

	afterEach(async () => {
		while (roots.length) {
			await rm(roots.pop()!, { recursive: true, force: true });
		}
	});

	test('uses trimmed repoRoot when set', () => {
		expect(resolveRepoRoot({ repoRoot: '  /app  ', moduleUrl: 'file:///ignored.ts' })).toBe('/app');
	});

	test('walks up from moduleUrl when repoRoot is omitted', async () => {
		const root = await mkdtemp(join(tmpdir(), 'rasputin-resolve-root-'));
		roots.push(root);
		await mkdir(join(root, '.git'));
		await mkdir(join(root, 'apps', 'api', 'src'), { recursive: true });
		const entry = join(root, 'apps', 'api', 'src', 'index.ts');
		await writeFile(entry, 'export {}');

		expect(resolveRepoRoot({ moduleUrl: pathToFileURL(entry).href })).toBe(root);
	});

	test('treats blank repoRoot and moduleUrl as missing', () => {
		expect(resolveRepoRoot({ repoRoot: '  ', moduleUrl: '\t' })).toBeUndefined();
		expect(resolveRepoRoot({})).toBeUndefined();
	});
});
