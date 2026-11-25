import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { InstrumentationManifestContent } from '@rasputin-ai/core';
import { rasputin } from '../../src/vite/plugin';
import { applyPluginHook, callPluginHook } from './call-plugin-hook';

const required = {
	release: 'a39498e31207580763ebac2c752a82fdb30b133b',
};

const PLUGIN_KEY = 'rp_sk_vite_plugin_key_9f3c2a1b';
const API_URL = 'http://rasputin.test';

type RecordedUpload = { url: string; authorization: string | null; body: Record<string, unknown> };

const installRecordingFetch = () => {
	const requests: RecordedUpload[] = [];
	const previousFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		requests.push({
			url,
			authorization: new Headers(init?.headers).get('authorization'),
			body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
		});
		if (url.endsWith('/preflight')) {
			return Response.json({
				status: 'success',
				payload: { outcome: 'upload', uploadToken: 'test-upload-token' },
			});
		}
		return Response.json(
			{ ok: true, payload: { verification: { status: 'verified', verified: 0, unresolved: [] } } },
			{ status: 201 },
		);
	}) as typeof fetch;
	return {
		requests,
		restore() {
			globalThis.fetch = previousFetch;
		},
	};
};

const productionConfig = {
	root: import.meta.dir,
	command: 'build' as const,
	mode: 'production',
	build: {},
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

const applyToEnvironment = (plugin: object) => {
	const hook = Reflect.get(plugin, 'applyToEnvironment');
	if (typeof hook !== 'function') throw new Error('missing applyToEnvironment');
	return hook as (environment: { name: string }) => boolean;
};

describe('rasputin sveltekit vite coordinator', () => {
	test('applyToEnvironment is ssr only', () => {
		expect(applyToEnvironment(firstPlugin())({ name: 'ssr' })).toBe(true);
		expect(applyToEnvironment(firstPlugin())({ name: 'client' })).toBe(false);
		expect(applyToEnvironment(sveltePlugin())({ name: 'ssr' })).toBe(true);
		expect(applyToEnvironment(sveltePlugin())({ name: 'client' })).toBe(false);
		const strip = rasputin(required)[2];
		if (!strip) throw new Error('missing client-maps plugin');
		expect(applyToEnvironment(strip)({ name: 'ssr' })).toBe(false);
		expect(applyToEnvironment(strip)({ name: 'client' })).toBe(true);
	});

	test('defaults hidden sourcemaps and strips them from the client bundle', () => {
		const plugins = rasputin(required);
		const plugin = plugins[0];
		const strip = plugins[2];
		if (!plugin || !strip) throw new Error('missing plugins');
		expect(callPluginHook(plugin.config, {})).toEqual({ build: { sourcemap: 'hidden' } });

		const bundle = {
			'app.js': {
				type: 'chunk',
				code: 'console.log(1)\n//# sourceMappingURL=app.js.map\n',
				fileName: 'app.js',
				map: { mappings: 'AAAA', file: 'app.js' },
			},
			'app.js.map': { type: 'asset', fileName: 'app.js.map', source: '{}' },
		};
		applyPluginHook(strip.generateBundle, { environment: { name: 'client' } }, [{}, bundle]);
		expect(bundle['app.js']?.map).toBeNull();
		expect(bundle['app.js']?.code).not.toContain('sourceMappingURL');
		expect(bundle['app.js.map']).toBeUndefined();
		expect(callPluginHook(plugin.config, { build: { sourcemap: true } })).toBeUndefined();
		expect(callPluginHook(plugin.config, { build: { sourcemap: false } })).toBeUndefined();
	});

	test('keeps client maps when the app asked for public sourcemaps', () => {
		const plugins = rasputin(required);
		const plugin = plugins[0];
		const strip = plugins[2];
		if (!plugin || !strip) throw new Error('missing plugins');
		callPluginHook(plugin.config, { build: { sourcemap: true } });
		const bundle = {
			'app.js': {
				type: 'chunk',
				code: 'console.log(1)\n//# sourceMappingURL=app.js.map\n',
				fileName: 'app.js',
				map: { mappings: 'AAAA', file: 'app.js' },
			},
			'app.js.map': { type: 'asset', fileName: 'app.js.map', source: '{}' },
		};
		applyPluginHook(strip.generateBundle, { environment: { name: 'client' } }, [{}, bundle]);
		expect(bundle['app.js']?.map).toEqual({ mappings: 'AAAA', file: 'app.js' });
		expect(bundle['app.js.map']).toBeDefined();
	});

	test('does not instrument client application modules', () => {
		const plugin = firstPlugin();
		expect(
			callPluginHook(
				plugin.transform,
				'export function checkout(id) { return id }\n',
				join(import.meta.dir, 'probe-app.ts'),
				{ ssr: false },
			),
		).toBeUndefined();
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
		expect(result.code).toContain('__rasputinRegisterFunctionMetricDeclarations');
		expect(result.code).not.toContain('__RASPUTIN_FUNCTION_METRICS_BUILD_KEY__');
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
			join(import.meta.dir, 'page.server.ts'),
			{ ssr: true },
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

	test('production SSR build uploads the server instrumentation manifest once', async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				buildId: 's_server_test',
				projectApiKey: PLUGIN_KEY,
				apiUrl: API_URL,
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, productionConfig);
			callPluginHook(
				plugin.transform,
				'export function load() { return 1 }\n',
				join(import.meta.dir, 'page.server.ts'),
				{ ssr: true },
			);
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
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
			expect(recorded.requests.map((item) => item.url)).toEqual([
				`${API_URL}/instrumentationManifest/preflight`,
				`${API_URL}/instrumentationManifest`,
			]);
			expect(recorded.requests[1]?.authorization).toBe(`Bearer ${PLUGIN_KEY}`);
			expect(recorded.requests[1]?.body.release).toBe(required.release);
			const manifest = recorded.requests[1]?.body.manifest as InstrumentationManifestContent;
			expect(manifest.schema_version).toBe(4);
			expect(manifest.sources).toEqual([
				expect.objectContaining({
					packageRelativePath: expect.stringMatching(/page\.server\.ts$/),
				}),
			]);
			expect(JSON.stringify(recorded.requests[1]?.body)).not.toContain('SECRET_SERVER_MAP');
		} finally {
			recorded.restore();
		}
	});

	test('client generateBundle never uploads artifacts', async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				buildId: 's_server_only',
				projectApiKey: PLUGIN_KEY,
				apiUrl: API_URL,
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, productionConfig);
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
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
				{},
				{ 'app.js': { type: 'chunk', code: 'console.log(1)', fileName: 'app.js' } },
				false,
			]);
			expect(recorded.requests).toEqual([]);
		} finally {
			recorded.restore();
		}
	});

	test('serve / HMR never uploads artifacts', async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				projectApiKey: PLUGIN_KEY,
				apiUrl: API_URL,
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, {
				root: import.meta.dir,
				command: 'serve',
				mode: 'development',
				build: {},
			});
			callPluginHook(
				plugin.transform,
				'export function load() { return 1 }\n',
				join(import.meta.dir, 'page.server.ts'),
				{ ssr: true },
			);
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
				{},
				{ 'app.js': { type: 'chunk', code: 'console.log(1)', fileName: 'app.js' } },
				false,
			]);
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
				{},
				{ 'server.js': { type: 'chunk', code: 'export function load(){}', fileName: 'server.js' } },
				false,
			]);
			expect(recorded.requests).toEqual([]);
		} finally {
			recorded.restore();
		}
	});

	test('forgets stale module plans on HMR', () => {
		const plugin = firstPlugin();
		const file = join(import.meta.dir, 'hmr-app.ts');
		callPluginHook(plugin.transform, 'export function first(id) { return id }\n', file, {
			ssr: true,
		});
		callPluginHook(plugin.handleHotUpdate, { file });
		const second = callPluginHook(
			plugin.transform,
			'export function second(id) { return id + 1 }\n',
			file,
			{ ssr: true },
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
			callPluginHook(plugin.transform, source, join(import.meta.dir, 'page.server.ts'), {
				ssr: true,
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
				'/app/node_modules/.vite/deps/@rasputin-ai_sveltekit_vite.js?v=1',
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
				{ ssr: true },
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
			`import * as $ from 'svelte/internal/server';
export default function Widget($$renderer) {
  function counted(n) { return n + 1 }
}
`,
			'C:/apps/web/src/browser/src/Widget.svelte',
			{ ssr: true },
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

	test('DSN-like projectApiKey values skip upload', async () => {
		const recorded = installRecordingFetch();
		try {
			for (const projectApiKey of ['rdn_public', 'https://rdn_public@api.rasputinai.dev/proj_1']) {
				const plugin = rasputin({
					...required,
					projectApiKey,
					apiUrl: API_URL,
				})[0];
				if (!plugin) throw new Error('missing plugin');
				callPluginHook(plugin.configResolved, productionConfig);
				await applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
					{},
					{
						'server.js': { type: 'chunk', code: 'export function load(){}', fileName: 'server.js' },
					},
					false,
				]);
			}
			expect(recorded.requests).toEqual([]);
		} finally {
			recorded.restore();
		}
	});

	test('missing projectApiKey skips upload and does not invent credentials', async () => {
		const recorded = installRecordingFetch();
		const previousKey = process.env.RASPUTIN_PROJECT_API_KEY;
		delete process.env.RASPUTIN_PROJECT_API_KEY;
		try {
			const plugin = rasputin({ ...required, apiUrl: API_URL, buildId: 's_no_key' })[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, productionConfig);
			callPluginHook(
				plugin.transform,
				'export function load() { return 1 }\n',
				join(import.meta.dir, 'page.server.ts'),
				{ ssr: true },
			);
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
				{},
				{ 'app.js': { type: 'chunk', code: 'console.log(1)', fileName: 'app.js' } },
				false,
			]);
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
				{},
				{ 'server.js': { type: 'chunk', code: 'export function load(){}', fileName: 'server.js' } },
				false,
			]);
			expect(recorded.requests).toEqual([]);
		} finally {
			if (previousKey === undefined) delete process.env.RASPUTIN_PROJECT_API_KEY;
			else process.env.RASPUTIN_PROJECT_API_KEY = previousKey;
			recorded.restore();
		}
	});

	test('upload failure is bounded and does not throw', async () => {
		const previousFetch = globalThis.fetch;
		const warnings: string[] = [];
		const previousWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(String(args[0] ?? ''));
		};
		globalThis.fetch = (async () =>
			new Response('nope', { status: 500 })) as unknown as typeof fetch;
		try {
			const plugin = rasputin({
				...required,
				projectApiKey: PLUGIN_KEY,
				apiUrl: API_URL,
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, productionConfig);
			await expect(
				applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
					{},
					{ 'app.js': { type: 'chunk', code: 'console.log(1)', fileName: 'app.js' } },
					false,
				]),
			).resolves.toBeUndefined();
			await expect(
				applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
					{},
					{
						'server.js': { type: 'chunk', code: 'export function load(){}', fileName: 'server.js' },
					},
					false,
				]),
			).resolves.toBeUndefined();
			expect(warnings.some((line) => line.includes('upload failed'))).toBe(true);
		} finally {
			console.warn = previousWarn;
			globalThis.fetch = previousFetch;
		}
	});

	test('projectApiKey is absent from uploaded artifacts', async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				buildId: 's_secret_scan',
				projectApiKey: PLUGIN_KEY,
				apiUrl: API_URL,
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, productionConfig);
			const transformed = callPluginHook(
				plugin.transform,
				'export function load() { return 1 }\n',
				join(import.meta.dir, 'page.server.ts'),
				{ ssr: true },
			);
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
				{},
				{
					'server.js': {
						type: 'chunk',
						code: 'export function load(){}',
						fileName: 'server.js',
						map: { mappings: 'AAAA', file: 'server.js' },
					},
				},
				false,
			]);
			expect(JSON.stringify(transformed)).not.toContain(PLUGIN_KEY);
			expect(JSON.stringify(recorded.requests.map((item) => item.body))).not.toContain(PLUGIN_KEY);
			expect(JSON.stringify(recorded.requests.map((item) => item.body))).not.toContain(
				'projectApiKey',
			);
		} finally {
			recorded.restore();
		}
	});
});
