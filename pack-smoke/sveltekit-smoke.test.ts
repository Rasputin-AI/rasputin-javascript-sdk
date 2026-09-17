import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

const sdkRoot = join(import.meta.dir, '..');
const coreDir = join(sdkRoot, 'packages/core');
const nodeDir = join(sdkRoot, 'packages/node');
const browserDir = join(sdkRoot, 'packages/browser');
const sveltekitDir = join(sdkRoot, 'packages/sveltekit');

type NpmPackResult = {
	filename: string;
	files: Array<{ path: string }>;
};

const publicEntries = [
	'@rasputin-ai/sveltekit',
	'@rasputin-ai/sveltekit/client',
	'@rasputin-ai/sveltekit/vite',
	'@rasputin-ai/sveltekit/runtime/node',
] as const;

const packPackage = async (directory: string, packDir: string) => {
	const output = await $`npm pack --json --pack-destination ${packDir}`.cwd(directory).text();
	const [result] = JSON.parse(output) as NpmPackResult[];
	if (!result?.filename.endsWith('.tgz')) throw new Error(`npm pack failed in ${directory}`);
	return {
		tarball: join(packDir, result.filename),
		files: result.files.map(({ path }) => path.replaceAll('\\', '/')),
	};
};

const declarationFiles = (directory: string): string[] => {
	const found: string[] = [];
	for (const name of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, name.name);
		if (name.isDirectory()) {
			found.push(...declarationFiles(path));
			continue;
		}
		if (name.name.endsWith('.d.ts')) found.push(path);
	}
	return found;
};

let workDir = '';
let jsOnlyDir = '';
let packDir = '';
let packedSveltekit: string[] = [];

beforeAll(async () => {
	await $`bun ${join(sdkRoot, 'scripts/build-package.ts')} ${sveltekitDir}`;
	packDir = mkdtempSync(join(tmpdir(), 'rasputin-sveltekit-pack-'));
	workDir = mkdtempSync(join(tmpdir(), 'rasputin-sveltekit-smoke-'));
	jsOnlyDir = mkdtempSync(join(tmpdir(), 'rasputin-sveltekit-js-only-'));
	const core = await packPackage(coreDir, packDir);
	const node = await packPackage(nodeDir, packDir);
	const browser = await packPackage(browserDir, packDir);
	const sveltekit = await packPackage(sveltekitDir, packDir);
	packedSveltekit = sveltekit.files;

	writeFileSync(
		join(workDir, 'package.json'),
		JSON.stringify({ name: 'sveltekit-pack-smoke', private: true, type: 'module' }, null, 2),
	);
	writeFileSync(
		join(workDir, 'consumer.mjs'),
		`import { rasputinServerHooks } from '@rasputin-ai/sveltekit';
import { rasputinClientHooks } from '@rasputin-ai/sveltekit/client';
import { rasputin } from '@rasputin-ai/sveltekit/vite';
import { node } from '@rasputin-ai/sveltekit/runtime/node';

if (typeof rasputinServerHooks !== 'function') throw new Error('missing server hooks');
if (typeof rasputinClientHooks !== 'function') throw new Error('missing client hooks');
if (typeof rasputin !== 'function') throw new Error('missing vite plugin');
if (typeof node !== 'function') throw new Error('missing node runtime');
`,
	);
	writeFileSync(
		join(workDir, 'tsconfig.json'),
		JSON.stringify(
			{
				compilerOptions: {
					target: 'es2022',
					module: 'esnext',
					moduleResolution: 'bundler',
					strict: true,
					skipLibCheck: true,
					allowJs: true,
					checkJs: true,
					noEmit: true,
					types: ['node'],
				},
				include: ['consumer.mjs'],
			},
			null,
			2,
		),
	);
	await $`npm install --no-package-lock ${core.tarball} ${node.tarball} ${browser.tarball} ${sveltekit.tarball} @sveltejs/kit@2.49.4 @sveltejs/vite-plugin-svelte@5 svelte@5.55.2 vite@6.3.5 typescript@5.8.3 @types/node@22.13.10`.cwd(
		workDir,
	);

	writeFileSync(
		join(jsOnlyDir, 'package.json'),
		JSON.stringify({ name: 'sveltekit-js-only-consumer', private: true, type: 'module' }, null, 2),
	);
	writeFileSync(
		join(jsOnlyDir, 'import-vite.mjs'),
		`import { rasputin } from '@rasputin-ai/sveltekit/vite';
if (typeof rasputin !== 'function') throw new Error('missing vite plugin');
`,
	);
	await $`npm install --no-package-lock ${core.tarball} ${node.tarball} ${browser.tarball} ${sveltekit.tarball}`.cwd(
		jsOnlyDir,
	);
}, 240_000);

afterAll(() => {
	if (workDir) rmSync(workDir, { recursive: true, force: true });
	if (jsOnlyDir) rmSync(jsOnlyDir, { recursive: true, force: true });
	if (packDir) rmSync(packDir, { recursive: true, force: true });
});

describe('packed @rasputin-ai/sveltekit', () => {
	test('published package.json has no workspace ranges or private workspace packages', () => {
		const installed = JSON.parse(
			readFileSync(join(workDir, 'node_modules/@rasputin-ai/sveltekit/package.json'), 'utf8'),
		) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		};
		expect(JSON.stringify(installed)).not.toContain('workspace:');
		expect(installed.devDependencies?.['@rasputin-ai/instrumentation']).toBeUndefined();
		expect(installed.devDependencies?.['@rasputin-ai/recorder']).toBeUndefined();
		expect(installed.dependencies?.['@rasputin-ai/browser']).toBeTruthy();
		expect(installed.dependencies?.['@rasputin-ai/core']).toBeTruthy();
		expect(installed.dependencies?.['@rasputin-ai/node']).toBeTruthy();
		expect(installed.peerDependencies?.['@sveltejs/kit']).toBeTruthy();
	});

	test('ships JS and declarations for every public entry', () => {
		for (const file of [
			'dist/index.js',
			'dist/index.d.ts',
			'dist/client/hooks.js',
			'dist/client/hooks.d.ts',
			'dist/vite/index.js',
			'dist/vite/index.d.ts',
			'dist/runtime/node.js',
			'dist/runtime/node.d.ts',
		]) {
			expect(packedSveltekit).toContain(file);
		}
	});

	test('imports every public entry without workspace aliases', async () => {
		const proc = Bun.spawn(['node', 'consumer.mjs'], {
			cwd: workDir,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		if (exitCode !== 0) {
			throw new Error(`packed sveltekit import failed:\n${stdout}\n${stderr}`);
		}
		for (const entry of publicEntries) {
			expect(stdout + stderr).not.toContain(`Cannot find module '${entry}'`);
		}
	});

	test('resolves public declarations without the private instrumentation package', async () => {
		const installed = join(workDir, 'node_modules/@rasputin-ai/sveltekit');
		const leaked = declarationFiles(installed).filter((file) =>
			readFileSync(file, 'utf8').includes('@rasputin-ai/instrumentation'),
		);
		expect(leaked).toEqual([]);
		const check = await $`npx tsc --noEmit -p tsconfig.json`.cwd(workDir).nothrow();
		if (check.exitCode !== 0) {
			throw new Error(
				`packed sveltekit declarations failed:\n${check.stderr.toString()}\n${check.stdout.toString()}`,
			);
		}
	});

	test('imports /vite from a JS-only packed install that did not add typescript', async () => {
		const installed = JSON.parse(
			readFileSync(join(jsOnlyDir, 'node_modules/@rasputin-ai/sveltekit/package.json'), 'utf8'),
		) as { dependencies?: Record<string, string> };
		expect(installed.dependencies?.typescript).toBeTruthy();
		expect(existsSync(join(jsOnlyDir, 'node_modules/typescript'))).toBe(true);
		const consumer = JSON.parse(readFileSync(join(jsOnlyDir, 'package.json'), 'utf8')) as {
			dependencies?: Record<string, string>;
		};
		expect(consumer.dependencies?.typescript).toBeUndefined();
		const proc = Bun.spawn(['node', 'import-vite.mjs'], {
			cwd: jsOnlyDir,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		if (exitCode !== 0) {
			throw new Error(`JS-only packed /vite import failed:\n${stdout}\n${stderr}`);
		}
	});
});
