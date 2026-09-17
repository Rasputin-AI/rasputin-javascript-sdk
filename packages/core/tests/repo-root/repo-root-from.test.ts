import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRootFrom } from '../../src/repo-root/repo-root-from';

describe('repoRootFrom', () => {
	const roots: string[] = [];

	afterEach(async () => {
		while (roots.length) {
			await rm(roots.pop()!, { recursive: true, force: true });
		}
	});

	const tempRoot = async () => {
		const root = await mkdtemp(join(tmpdir(), 'rasputin-repo-root-'));
		roots.push(root);
		return root;
	};

	const moduleUrl = (filePath: string) => pathToFileURL(filePath).href;

	test('returns git root in a monorepo layout', async () => {
		const root = await tempRoot();
		await mkdir(join(root, '.git'));
		await mkdir(join(root, 'apps', 'api', 'src'), { recursive: true });
		const entry = join(root, 'apps', 'api', 'src', 'index.ts');
		await writeFile(entry, 'export {}');

		expect(repoRootFrom(moduleUrl(entry))).toBe(root);
	});

	test('falls back to nearest package.json without git', async () => {
		const root = await tempRoot();
		await mkdir(join(root, 'apps', 'api', 'src'), { recursive: true });
		await writeFile(join(root, 'apps', 'api', 'package.json'), '{}');
		const entry = join(root, 'apps', 'api', 'src', 'index.ts');
		await writeFile(entry, 'export {}');

		expect(repoRootFrom(moduleUrl(entry))).toBe(join(root, 'apps', 'api'));
	});

	test('prefers git root over nested package.json', async () => {
		const root = await tempRoot();
		await mkdir(join(root, '.git'));
		await mkdir(join(root, 'apps', 'api', 'src'), { recursive: true });
		await writeFile(join(root, 'package.json'), '{}');
		await writeFile(join(root, 'apps', 'api', 'package.json'), '{}');
		const entry = join(root, 'apps', 'api', 'src', 'index.ts');
		await writeFile(entry, 'export {}');

		expect(repoRootFrom(moduleUrl(entry))).toBe(root);
	});
});
