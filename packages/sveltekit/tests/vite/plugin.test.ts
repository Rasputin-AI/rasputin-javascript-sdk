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

const scanForSecret = (value: unknown, secret: string): boolean =>
	JSON.stringify(value).includes(secret);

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

	test('production client build uploads BrowserArtifact once with the client identity', async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				buildId: 'b_client_test',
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
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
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
			expect(recorded.requests).toHaveLength(1);
			expect(recorded.requests[0]?.url).toBe(`${API_URL}/browserArtifacts`);
			expect(recorded.requests[0]?.authorization).toBe(`Bearer ${PLUGIN_KEY}`);
			expect(recorded.requests[0]?.body.buildId).toBe('b_client_test');
			expect(recorded.requests[0]?.body.release).toBe(required.release);
			const artifact = recorded.requests[0]?.body.artifact as {
				buildId: string;
				schema_version: number;
			};
			expect(artifact.buildId).toBe('b_client_test');
			expect(artifact.schema_version).toBe(1);
		} finally {
			recorded.restore();
		}
	});

	test('uploads client source maps and strips them from deployable output', async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				buildId: 'b_client_maps',
				projectApiKey: PLUGIN_KEY,
				apiUrl: API_URL,
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, productionConfig);
			const map = {
				version: 3,
				file: 'app.js',
				sources: ['src/app.ts'],
				sourcesContent: ['export const x = 1\n'],
				mappings: 'AAAA',
			};
			const bundle = {
				'app.js': {
					type: 'chunk',
					code: 'function x(){}\n//# sourceMappingURL=app.js.map\n',
					fileName: '_app/immutable/chunks/Cr209Vc3.js',
					map,
				},
				'app.js.map': { type: 'asset', fileName: 'app.js.map', source: '{}' },
			};
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
				{},
				bundle,
				false,
			]);
			expect(bundle['app.js'].map).toBeNull();
			expect(bundle['app.js'].code).not.toContain('sourceMappingURL');
			expect(Reflect.get(bundle, 'app.js.map')).toBeUndefined();
			const artifact = recorded.requests[0]?.body.artifact as {
				debugImages?: Array<{ debugId?: string; fileName?: string; map?: unknown }>;
			};
			expect(artifact.debugImages?.[0]).toEqual({
				debugId: expect.any(String),
				fileName: '_app/immutable/chunks/Cr209Vc3.js',
				map: {
					version: 3,
					file: 'app.js',
					sources: ['src/app.ts'],
					mappings: 'AAAA',
				},
			});
		} finally {
			recorded.restore();
		}
	});

	test('production SSR build uploads the server instrumentation manifest once', async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				serverBuildId: 's_server_test',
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
			expect(manifest.schema_version).toBe(3);
			expect(manifest.functions).toHaveLength(1);
			expect(manifest.functions[0]?.metricsDeclaration).toMatchObject({
				runtime_id: manifest.functions[0]?.functionId,
				identity_kind: 'stable',
				descriptor: { binding_name: 'load' },
			});
			expect(JSON.stringify(recorded.requests[1]?.body)).not.toContain('SECRET_SERVER_MAP');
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
				'export function checkout(id) { return id }\n',
				join(import.meta.dir, 'probe-app.ts'),
				{ ssr: false },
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
				await applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
					{},
					{ 'app.js': { type: 'chunk', code: 'console.log(1)', fileName: 'app.js' } },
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
			const plugin = rasputin({ ...required, apiUrl: API_URL, buildId: 'b_no_key' })[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, productionConfig);
			callPluginHook(
				plugin.transform,
				'export function checkout(id) { return id }\n',
				join(import.meta.dir, 'probe-app.ts'),
				{ ssr: false },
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

	test("client and server builds never upload each other's artifact", async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				buildId: 'b_client_only',
				serverBuildId: 's_server_only',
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
			expect(recorded.requests.map((item) => item.url)).toEqual([`${API_URL}/browserArtifacts`]);
			expect(
				(recorded.requests[0]?.body.artifact as { buildId?: string } | undefined)?.buildId,
			).toBe('b_client_only');
			expect(recorded.requests[0]?.body.manifest).toBeUndefined();
			recorded.requests.length = 0;
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
				{},
				{ 'server.js': { type: 'chunk', code: 'export function load(){}', fileName: 'server.js' } },
				false,
			]);
			expect(recorded.requests.map((item) => item.url)).toEqual([
				`${API_URL}/instrumentationManifest/preflight`,
				`${API_URL}/instrumentationManifest`,
			]);
			expect(recorded.requests[1]?.body.artifact).toBeUndefined();
			expect(
				(recorded.requests[1]?.body.manifest as { schema_version?: number } | undefined)
					?.schema_version,
			).toBe(3);
		} finally {
			recorded.restore();
		}
	});

	test('projectApiKey is absent from browser-consumable output and uploaded artifacts', async () => {
		const recorded = installRecordingFetch();
		try {
			const plugin = rasputin({
				...required,
				buildId: 'b_secret_scan',
				projectApiKey: PLUGIN_KEY,
				apiUrl: API_URL,
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, productionConfig);
			const transformed = callPluginHook(
				plugin.transform,
				'export function checkout(id) { return id }\n',
				join(import.meta.dir, 'probe-app.ts'),
				{ ssr: false },
			);
			const identity = String(
				applyPluginHook(plugin.load, { environment: { name: 'client' } }, [
					'\0virtual:rasputin-identity',
				]),
			);
			const bundle = {
				'app.js': {
					type: 'chunk',
					code: 'console.log(1)',
					fileName: 'app.js',
					map: { mappings: 'AAAA', file: 'app.js' },
				},
				'app.js.map': { type: 'asset', fileName: 'app.js.map', source: '{"version":3}' },
			};
			await applyPluginHook(plugin.generateBundle, { environment: { name: 'client' } }, [
				{},
				bundle,
				false,
			]);
			expect(scanForSecret(transformed, PLUGIN_KEY)).toBe(false);
			expect(identity).not.toContain(PLUGIN_KEY);
			expect(identity).not.toContain('projectApiKey');
			expect(bundle['app.js'].code).not.toContain(PLUGIN_KEY);
			expect(bundle['app.js'].map).toBeNull();
			expect(Reflect.get(bundle, 'app.js.map')).toBeUndefined();
			expect(scanForSecret(recorded.requests[0]?.body.artifact, PLUGIN_KEY)).toBe(false);
			expect(JSON.stringify(recorded.requests[0]?.body.artifact)).not.toContain('projectApiKey');
		} finally {
			recorded.restore();
		}
	});
});
