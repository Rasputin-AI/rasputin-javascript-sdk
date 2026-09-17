import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	resolveTransformCacheDir,
	transformSourceCached,
} from '../../src/auto-instrumentation/transform-disk-cache';

const caches: string[] = [];

const tempCache = () => {
	const directory = mkdtempSync(join(tmpdir(), 'rasputin-transform-cache-'));
	caches.push(directory);
	return directory;
};

afterEach(() => {
	for (const directory of caches.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe('transform disk cache', () => {
	test('reuses a previous rewrite for the same file and source', () => {
		const directory = tempCache();
		const filePath = resolve('packages/node/tests/auto-instrumentation/fixtures/cached.ts');
		const source = 'export function add(a, b) { return a + b; }\n';
		const first = transformSourceCached(source, { filePath }, { directory });
		const second = transformSourceCached(source, { filePath }, { directory });
		expect(first?.code).toBe(second?.code);
		expect(first?.delta.functions[0]?.name).toBe('add');
		expect(readdirSync(directory)).toHaveLength(1);
	});

	test('keeps separate entries when the file path changes', () => {
		const directory = tempCache();
		const source = 'export function add(a, b) { return a + b; }\n';
		const left = transformSourceCached(
			source,
			{ filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/left.ts') },
			{ directory },
		);
		const right = transformSourceCached(
			source,
			{ filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/right.ts') },
			{ directory },
		);
		expect(left?.delta.functions[0]?.functionId).not.toBe(right?.delta.functions[0]?.functionId);
		expect(readdirSync(directory)).toHaveLength(2);
	});

	test('default cache lives in a project or user trust domain, not the shared temp dir', () => {
		const directory = resolveTransformCacheDir();
		expect(directory.includes('rasputin')).toBe(true);
		expect(directory.startsWith(tmpdir())).toBe(false);
		expect(directory.startsWith(homedir()) || directory.includes('node_modules')).toBe(true);
	});

	test('creates cache files with owner-only permissions when the filesystem honors them', () => {
		const directory = tempCache();
		transformSourceCached(
			'export function add(a, b) { return a + b; }\n',
			{ filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/perms.ts') },
			{ directory },
		);
		const [name] = readdirSync(directory);
		if (!name) throw new Error('missing cache file');
		const mode = statSync(join(directory, name)).mode;
		if (process.platform !== 'win32') {
			expect(mode & 0o077).toBe(0);
		}
	});

	test('does not reuse an unverified transform when verification is on', () => {
		const directory = tempCache();
		const filePath = resolve('packages/node/tests/auto-instrumentation/fixtures/verify-mode.ts');
		const source = 'export function add(a, b) { return a + b; }\n';
		const unverified = transformSourceCached(
			source,
			{ filePath, verifyTransform: false },
			{ directory },
		);
		const verified = transformSourceCached(
			source,
			{ filePath, verifyTransform: true },
			{ directory },
		);
		expect(unverified?.code).toBe(verified?.code);
		expect(readdirSync(directory)).toHaveLength(2);
	});

	test('evicts the oldest entries when the cache is full', () => {
		const directory = tempCache();
		for (const name of ['a', 'b', 'c'] as const) {
			transformSourceCached(
				`export function ${name}() { return 1; }\n`,
				{ filePath: resolve(`packages/node/tests/auto-instrumentation/fixtures/${name}.ts`) },
				{ directory, limit: 2 },
			);
		}
		expect(readdirSync(directory)).toHaveLength(2);
	});
});
