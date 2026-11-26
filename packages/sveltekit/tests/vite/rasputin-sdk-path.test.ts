import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	isRasputinSdkPath,
	modulePathAndQuery,
	normalizeModulePath,
} from '../../src/vite/rasputin-sdk-path';

const packagesRoot = resolve(import.meta.dir, '../../..');
const workspace = {
	nodeSrc: resolve(packagesRoot, 'node/src/internal.ts'),
	nodeDist: resolve(packagesRoot, 'node/dist/internal.js'),
	coreSrc: resolve(packagesRoot, 'core/src/index.ts'),
	sveltekitSrc: resolve(packagesRoot, 'sveltekit/src/index.ts'),
	sveltekitDist: resolve(packagesRoot, 'sveltekit/dist/index.js'),
	sveltekitSvelte: resolve(packagesRoot, 'sveltekit/src/internal/Widget.svelte'),
};

describe('isRasputinSdkPath', () => {
	test('matches this workspace Rasputin src and dist', () => {
		expect(isRasputinSdkPath(workspace.nodeSrc)).toBe(true);
		expect(isRasputinSdkPath(workspace.nodeDist)).toBe(true);
		expect(isRasputinSdkPath(workspace.coreSrc)).toBe(true);
		expect(isRasputinSdkPath(workspace.sveltekitSrc)).toBe(true);
		expect(isRasputinSdkPath(workspace.sveltekitDist)).toBe(true);
		expect(isRasputinSdkPath(workspace.sveltekitSvelte)).toBe(true);
	});

	test('matches node_modules, pnpm, bun, yarn, and packed layouts', () => {
		expect(isRasputinSdkPath('/app/node_modules/@rasputin-ai/node/dist/internal.js')).toBe(true);
		expect(isRasputinSdkPath('/app/node_modules/@rasputin-ai/express/dist/index.js')).toBe(true);
		expect(isRasputinSdkPath('/app/node_modules/@rasputin-ai/fastify/dist/index.js')).toBe(true);
		expect(isRasputinSdkPath('/app/node_modules/@rasputin-ai/hono/dist/index.js')).toBe(true);
		expect(isRasputinSdkPath('@rasputin-ai/node/dist/internal.js')).toBe(true);
		expect(
			isRasputinSdkPath(
				'/app/node_modules/.pnpm/@rasputin-ai+node@0.6.1/node_modules/@rasputin-ai/node/dist/internal.js',
			),
		).toBe(true);
		expect(
			isRasputinSdkPath(
				'/app/node_modules/.bun/@rasputin-ai+node@0.6.1/node_modules/@rasputin-ai/node/dist/index.js',
			),
		).toBe(true);
		expect(
			isRasputinSdkPath(
				'/app/.yarn/cache/@rasputin-ai-node-npm-0.6.1-hash.zip/node_modules/@rasputin-ai/node/dist/index.js',
			),
		).toBe(true);
		expect(isRasputinSdkPath('/tmp/rasputin-ai-sveltekit-0.6.1/package/dist/index.js')).toBe(true);
		expect(isRasputinSdkPath('/tmp/rasputin-ai-node-0.6.1/dist/index.js')).toBe(true);
	});

	test('matches Vite optimized deps, export suffixes, hashes, and query strings', () => {
		expect(isRasputinSdkPath('/app/node_modules/.vite/deps/@rasputin-ai_node.js')).toBe(true);
		expect(isRasputinSdkPath('/app/node_modules/.vite/deps/@rasputin-ai_sveltekit.js?v=1')).toBe(
			true,
		);
		expect(isRasputinSdkPath('/app/node_modules/.vite/deps/@rasputin-ai_sveltekit_vite.js')).toBe(
			true,
		);
		expect(
			isRasputinSdkPath('/app/node_modules/.vite/deps/@rasputin-ai_sveltekit_vite.js?v=abc'),
		).toBe(true);
		expect(
			isRasputinSdkPath('/app/node_modules/.vite/deps/@rasputin-ai_sveltekit_runtime_node.js'),
		).toBe(true);
		expect(isRasputinSdkPath('/app/node_modules/.vite/deps/@rasputin-ai_node-abc123.js')).toBe(
			true,
		);
		expect(
			isRasputinSdkPath('/app/node_modules/.vite/deps/@rasputin-ai_sveltekit_vite-abc123.js'),
		).toBe(true);
	});

	test('matches Windows extended-length paths, file URLs, and query strings', () => {
		const winSrc = workspace.nodeSrc.replaceAll('/', '\\');
		expect(isRasputinSdkPath(`\\\\?\\${winSrc}`)).toBe(true);
		expect(isRasputinSdkPath(`\\\\?\\${winSrc}?svelte&type=script`)).toBe(true);
		expect(isRasputinSdkPath(pathToFileURL(workspace.nodeSrc).href)).toBe(true);
		expect(isRasputinSdkPath(`${workspace.sveltekitSrc}?t=123`)).toBe(true);
		expect(
			isRasputinSdkPath(
				'/app/node_modules/@rasputin-ai/sveltekit/dist/Widget.svelte?svelte&type=script',
			),
		).toBe(true);
	});

	test('does not skip similarly named user directories', () => {
		expect(isRasputinSdkPath('C:/apps/web/src/browser/src/lib.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/apps/core/dist/index.js')).toBe(false);
		expect(isRasputinSdkPath('C:/apps/node/src/server.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/apps/web/src/instrumentation/src/trace.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/app/src/routes/+page.server.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/app/src/lib/format.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/apps/web/src/browser/src/Widget.svelte')).toBe(false);
		expect(isRasputinSdkPath('C:/apps/acme/packages/core/src/index.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/apps/acme/packages/node/src/server.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/apps/acme/packages/browser/src/app.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/apps/acme/packages/browser/dist/app.js')).toBe(false);
		expect(isRasputinSdkPath('C:/repo/packages/sveltekit/src/internal/Widget.svelte')).toBe(false);
		expect(isRasputinSdkPath('C:/repo/packages/node/dist/internal.js')).toBe(false);
		expect(
			isRasputinSdkPath(
				'C:/repo/packages/sveltekit/fixtures/adapter-node/src/routes/+page.server.ts',
			),
		).toBe(false);
		expect(isRasputinSdkPath('C:/repo/packages/sveltekit/tests/vite/probe-app.ts')).toBe(false);
		expect(
			isRasputinSdkPath('C:/apps/web/src/routes/+page.svelte?svelte&type=script&compiler=5'),
		).toBe(false);
		expect(isRasputinSdkPath('/tmp/rasputin-ai-core-notes/src/index.ts')).toBe(false);
		expect(isRasputinSdkPath('C:/app/.vite/deps/@rasputin-ai_browser.js')).toBe(false);
		expect(isRasputinSdkPath('/app/node_modules/.vite/deps/@rasputin-ai_other.js')).toBe(false);
	});

	test('does not skip this package fixtures or tests', () => {
		expect(
			isRasputinSdkPath(
				resolve(packagesRoot, 'sveltekit/fixtures/adapter-node/src/hooks.server.ts'),
			),
		).toBe(false);
		expect(isRasputinSdkPath(resolve(packagesRoot, 'sveltekit/tests/vite/probe-app.ts'))).toBe(
			false,
		);
	});
});

describe('normalizeModulePath', () => {
	test('strips Windows extended-length prefixes before query splitting', () => {
		expect(normalizeModulePath('\\\\?\\C:\\app\\src\\lib.ts?svelte')).toBe('c:/app/src/lib.ts');
		expect(modulePathAndQuery('\\\\?\\C:\\app\\Widget.svelte?svelte&type=script')).toEqual({
			path: 'c:/app/Widget.svelte',
			query: 'svelte&type=script',
		});
	});
});
