import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rasputin } from '../../src/vite/plugin';
import { applyPluginHook, callPluginHook } from './call-plugin-hook';

const required = {
	release: 'a39498e31207580763ebac2c752a82fdb30b133b',
};

const sveltePlugin = () => {
	const plugin = rasputin(required)[1];
	if (!plugin) throw new Error('missing svelte plugin');
	return plugin;
};

const firstPlugin = () => {
	const plugin = rasputin(required)[0];
	if (!plugin) throw new Error('missing plugin');
	return plugin;
};

describe('rasputin sveltekit vite coordinator', () => {
	test('instruments client application modules', () => {
		const plugin = firstPlugin();
		const result = callPluginHook(
			plugin.transform,
			'export function checkout(id) { return id }\n',
			join(import.meta.dir, 'probe-app.ts'),
			{ ssr: false },
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected client transform');
		}
		expect(result.code).toContain('rasputin.instrumented.v3');
		expect(result.code).toContain('checkout');
	});

	test('instruments server application modules during SSR', () => {
		const plugin = firstPlugin();
		const result = callPluginHook(
			plugin.transform,
			`export function load() { return { ok: true } }\nexport function helper(id) { return id + 1 }\n`,
			join(import.meta.dir, 'page.server.ts'),
			{ ssr: true },
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected server transform');
		}
		expect(result.code).toContain('rasputin.instrumented.v3');
		expect(result.code).toContain('helper');
		expect(result.code).toContain('load');
	});

	test('does not instrument server-only modules in the client target', () => {
		const plugin = firstPlugin();
		expect(
			callPluginHook(
				plugin.transform,
				'export function load() { return 1 }\n',
				'/apps/web/src/routes/+page.server.ts',
				{ ssr: false },
			),
		).toBeUndefined();
	});

	test('instruments without credentials during analysis', () => {
		const plugin = firstPlugin();
		const result = callPluginHook(
			plugin.transform,
			'export function checkout(id) { return id }\n',
			join(import.meta.dir, 'probe-app.ts'),
			{ ssr: false },
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected transform without credentials');
		}
		expect(result.code).toContain('rasputin.instrumented.v3');
		expect(JSON.stringify(result)).not.toContain('projectApiKey');
	});

	test('fails closed on unknown build environments', () => {
		const plugin = firstPlugin();
		const result = applyPluginHook(plugin.transform, { environment: { name: 'worker' } }, [
			'export function checkout(id) { return id }\n',
			join(import.meta.dir, 'probe-app.ts'),
			{ ssr: false },
		]);
		expect(result).toBeUndefined();
	});

	test('allocates independent client and server build ids', () => {
		const plugin = firstPlugin();
		callPluginHook(plugin.configResolved, {
			root: import.meta.dir,
			command: 'build',
			mode: 'production',
			build: {},
		});
		const clientIdentity = String(
			applyPluginHook(plugin.load, { environment: { name: 'client' } }, [
				'\0virtual:rasputin-identity',
			]),
		);
		const serverIdentity = String(
			applyPluginHook(plugin.load, { environment: { name: 'ssr' } }, [
				'\0virtual:rasputin-identity',
			]),
		);
		expect(clientIdentity).toContain('__RASPUTIN_BUILD_ID__');
		expect(clientIdentity).toMatch(/b_[0-9a-f-]+/);
		expect(serverIdentity).toBe('export {};');
		expect(clientIdentity).not.toContain('projectApiKey');
	});

	test('writes client and server artifacts separately', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-sveltekit-'));
		const plugin = rasputin({ ...required, artifactsDir: directory, buildId: 'b_client_test' })[0];
		if (!plugin) throw new Error('missing plugin');
		callPluginHook(plugin.configResolved, {
			root: import.meta.dir,
			command: 'build',
			mode: 'production',
			build: {},
		});
		callPluginHook(
			plugin.transform,
			'export function checkout(id) { return id }\n',
			join(import.meta.dir, 'probe-app.ts'),
			{ ssr: false },
		);
		callPluginHook(
			plugin.transform,
			'export function load() { return 1 }\n',
			join(import.meta.dir, 'page.server.ts'),
			{ ssr: true },
		);
		applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
			{},
			{
				'app.js': {
					type: 'chunk',
					code: 'console.log(1)',
					fileName: 'app.js',
					map: { mappings: '' },
				},
			},
			false,
		]);
		applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
			{},
			{
				'server.js': {
					type: 'chunk',
					code: 'export function load(){}',
					fileName: 'server.js',
					map: { mappings: 'SECRET_SERVER_MAP' },
				},
			},
			false,
		]);
		const clientArtifacts = readFileSync(join(directory, 'artifacts.json'), 'utf8');
		const serverManifest = readFileSync(
			join(directory, 'server', 'instrumentation-manifest.json'),
			'utf8',
		);
		expect(clientArtifacts).toContain('b_client_test');
		expect(clientArtifacts).not.toContain('SECRET_SERVER_MAP');
		expect(serverManifest).toContain('"kind": "server"');
		expect(JSON.parse(clientArtifacts).kind).toBe('browser');
	});

	test('does not persist artifacts during serve / HMR', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-sveltekit-dev-'));
		const plugin = rasputin({ ...required, artifactsDir: directory })[0];
		if (!plugin) throw new Error('missing plugin');
		callPluginHook(plugin.configResolved, {
			root: import.meta.dir,
			command: 'serve',
			mode: 'development',
			build: {},
		});
		callPluginHook(
			plugin.transform,
			'export function checkout(id) { return id }\n',
			join(import.meta.dir, 'probe-app.ts'),
			{ ssr: false },
		);
		applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
			{},
			{ 'app.js': { type: 'chunk', code: 'console.log(1)', fileName: 'app.js' } },
			false,
		]);
		expect(() => readFileSync(join(directory, 'artifacts.json'), 'utf8')).toThrow();
	});

	test('forgets stale module plans on HMR', () => {
		const plugin = firstPlugin();
		const file = join(import.meta.dir, 'hmr-app.ts');
		callPluginHook(plugin.transform, 'export function first(id) { return id }\n', file, {
			ssr: false,
		});
		callPluginHook(plugin.handleHotUpdate, { file });
		const second = callPluginHook(
			plugin.transform,
			'export function second(id) { return id + 1 }\n',
			file,
			{ ssr: false },
		);
		if (!second || typeof second !== 'object' || !('code' in second)) {
			throw new Error('expected second transform');
		}
		expect(second.code).toContain('second');
		expect(second.code).not.toContain('function first');
	});

	test('skips already-instrumented modules', () => {
		const plugin = firstPlugin();
		const source = '/*rasputin.instrumented.v3*/export function checkout(id) { return id }\n';
		expect(
			callPluginHook(plugin.transform, source, join(import.meta.dir, 'probe-app.ts'), {
				ssr: false,
			}),
		).toBeUndefined();
	});

	test('does not instrument Rasputin SDK modules on either transform pass', () => {
		const plugin = firstPlugin();
		const svelte = sveltePlugin();
		const source = 'export function counted(n) { return n + 1 }\n';
		const packagesRoot = join(import.meta.dir, '../../..');
		expect(
			callPluginHook(plugin.transform, source, join(packagesRoot, 'node/dist/internal.js'), {
				ssr: true,
			}),
		).toBeUndefined();
		expect(
			callPluginHook(
				plugin.transform,
				source,
				'/app/node_modules/@rasputin-ai/node/dist/internal.js',
				{ ssr: true },
			),
		).toBeUndefined();
		expect(
			callPluginHook(
				plugin.transform,
				source,
				'/app/node_modules/.vite/deps/@rasputin-ai_node.js',
				{
					ssr: true,
				},
			),
		).toBeUndefined();
		expect(
			callPluginHook(
				plugin.transform,
				source,
				'/app/node_modules/.vite/deps/@rasputin-ai_sveltekit_client.js?v=1',
				{ ssr: false },
			),
		).toBeUndefined();
		expect(
			callPluginHook(
				plugin.transform,
				source,
				'/app/node_modules/.vite/deps/@rasputin-ai_node-abc123.js',
				{ ssr: true },
			),
		).toBeUndefined();
		expect(
			callPluginHook(
				svelte.transform,
				source,
				join(packagesRoot, 'sveltekit/src/internal/Widget.svelte'),
				{ ssr: false },
			),
		).toBeUndefined();
		expect(
			callPluginHook(
				svelte.transform,
				source,
				'/app/node_modules/@rasputin-ai/sveltekit/dist/Widget.svelte',
				{ ssr: true },
			),
		).toBeUndefined();
	});

	test('instruments user modules that only resemble SDK paths or mention runtime strings', () => {
		const plugin = firstPlugin();
		const svelte = sveltePlugin();
		const js = callPluginHook(
			plugin.transform,
			'const RASPUTIN_HANDLE_RUN_PREFIX = "__rasputinHandleRun__";\nexport function counted(n) { return n + 1 }\n',
			'C:/apps/web/src/browser/src/lib.ts',
			{ ssr: true },
		);
		if (!js || typeof js !== 'object' || !('code' in js)) {
			throw new Error('expected user JS transform');
		}
		expect(js.code).toContain('rasputin.instrumented.v3');
		const core = callPluginHook(
			plugin.transform,
			'export function counted(n) { return n + 1 }\n',
			'C:/apps/core/dist/index.js',
			{ ssr: true },
		);
		if (!core || typeof core !== 'object' || !('code' in core)) {
			throw new Error('expected user core transform');
		}
		expect(core.code).toContain('rasputin.instrumented.v3');
		const compiled = callPluginHook(
			svelte.transform,
			'export function counted(n) { return n + 1 }\n',
			'C:/apps/web/src/browser/src/Widget.svelte',
			{ ssr: false },
		);
		if (!compiled || typeof compiled !== 'object' || !('code' in compiled)) {
			throw new Error('expected user Svelte transform');
		}
		expect(compiled.code).toContain('rasputin.instrumented.v3');
		const monorepoCore = callPluginHook(
			plugin.transform,
			'export function counted(n) { return n + 1 }\n',
			'C:/apps/acme/packages/core/src/index.ts',
			{ ssr: true },
		);
		if (!monorepoCore || typeof monorepoCore !== 'object' || !('code' in monorepoCore)) {
			throw new Error('expected user monorepo core transform');
		}
		expect(monorepoCore.code).toContain('rasputin.instrumented.v3');
		const namedSveltekit = callPluginHook(
			plugin.transform,
			'export function counted(n) { return n + 1 }\n',
			'C:/repo/packages/node/dist/internal.js',
			{ ssr: true },
		);
		if (!namedSveltekit || typeof namedSveltekit !== 'object' || !('code' in namedSveltekit)) {
			throw new Error('expected similarly named user package transform');
		}
		expect(namedSveltekit.code).toContain('rasputin.instrumented.v3');
	});

	test('keeps instrumenting when the incoming sourcemap cannot be read', () => {
		const plugin = firstPlugin();
		const result = applyPluginHook(
			plugin.transform,
			{
				environment: { name: 'ssr' },
				getCombinedSourcemap() {
					throw new Error('sourcemap unavailable');
				},
			},
			[
				'export function checkout(id) { return id }\n',
				join(import.meta.dir, 'page.server.ts'),
				{ ssr: true },
			],
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected transform without incoming map');
		}
		expect(result.code).toContain('rasputin.instrumented.v3');
	});
});
