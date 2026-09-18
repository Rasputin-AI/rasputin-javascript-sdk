import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rasputin } from '../../src/vite/plugin.ts';
import { applyPluginHook, callPluginHook } from './call-plugin-hook.ts';

const required = {
	release: 'a39498e31207580763ebac2c752a82fdb30b133b',
};

const firstPlugin = () => {
	const plugin = rasputin(required)[0];
	if (!plugin) throw new Error('missing plugin');
	return plugin;
};

describe('rasputin vite plugin', () => {
	test('instruments application modules and assigns stable function ids', () => {
		const plugin = firstPlugin();
		const filePath = join(import.meta.dir, 'probe-app.ts');
		const source = `export function checkout(id) { return id }\n`;
		const result = callPluginHook(plugin.transform, source, filePath);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('transform returned nothing');
		}
		expect(result.code).toContain('rasputin.instrumented.v3');
		expect(result.code).toContain('checkout');
		expect(result.code).toContain('.register(');
		expect(result.code).toContain('runtimes:[]');
		expect(result.code).toContain('"checkout"');
		expect(result.code).toContain('__rasputinRegisterIdentities');
		expect(result.code).not.toContain('sourceMappingURL=');
		if (!('map' in result) || !result.map || typeof result.map !== 'object') {
			throw new Error('transform did not emit a source map');
		}
		if (!('mappings' in result.map) || typeof result.map.mappings !== 'string') {
			throw new Error('transform map missing mappings');
		}
		expect(result.map.mappings.length).toBeGreaterThan(0);
	});

	test('skips SSR transforms and server modules', () => {
		const plugin = firstPlugin();
		const source = `export function checkout(id) { return id }\n`;
		expect(
			callPluginHook(plugin.transform, source, join(import.meta.dir, 'probe-app.ts'), {
				ssr: true,
			}),
		).toBeUndefined();
		expect(
			callPluginHook(plugin.transform, source, join(import.meta.dir, 'hooks.server.ts')),
		).toBeUndefined();
		expect(
			callPluginHook(
				plugin.transform,
				source,
				join(import.meta.dir, '../../recorder/src/registry.ts'),
			),
		).toBeUndefined();
	});

	test('does not instrument the published browser runtime', () => {
		const plugin = firstPlugin();
		const source = `export function checkout(id) { return id }\n`;
		for (const filePath of [
			'/repos/rasputin-javascript-sdk/browser/dist/index.js',
			'/repos/rasputin-javascript-sdk/packages/browser/dist/index.js',
			'C:\\dev\\repos\\rasputin-javascript-sdk\\browser\\dist\\index.js',
			'C:\\dev\\repos\\rasputin-javascript-sdk\\packages\\browser\\dist\\index.js',
			'/repos/app/node_modules/@rasputin-ai/browser/dist/index.js',
		]) {
			const result = callPluginHook(plugin.transform, source, filePath);
			if (!result || typeof result !== 'object' || !('code' in result)) {
				throw new Error(`expected identity prepend for ${filePath}`);
			}
			expect(result.code).toContain("import 'virtual:rasputin-identity'");
			expect(result.code).toContain(source.trim());
			expect(result.code).not.toContain('rasputin.instrumented');
		}
		const runtime = `const SLOT = Symbol.for('rasputin.browser.client.v1');\nexport function checkout(id) { return id }\n`;
		expect(
			callPluginHook(plugin.transform, runtime, join(import.meta.dir, 'probe-app.ts')),
		).toBeUndefined();
	});

	test('onlyIfPathIncludes keeps workspace packages out', () => {
		const plugin = rasputin({ ...required, onlyIfPathIncludes: ['/apps/web/src/'] })[0];
		if (!plugin) throw new Error('missing plugin');
		const source = `export function checkout(id) { return id }\n`;
		expect(
			callPluginHook(plugin.transform, source, '/repos/rasputin/packages/~ui/src/lib/button.ts'),
		).toBeUndefined();
		expect(
			callPluginHook(plugin.transform, source, '/repos/rasputin/apps/web/src/lib/store.svelte.ts'),
		).toBeUndefined();
		const result = callPluginHook(
			plugin.transform,
			source,
			'/repos/rasputin/apps/web/src/lib/checkout.ts',
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected app module to instrument');
		}
		expect(result.code).toContain('rasputin.instrumented.v3');
	});

	test('does not prepend init into src/main.ts or hooks.client.ts', () => {
		const plugin = rasputin({
			...required,
			bootstrapImports: ['$lib/rasputin-browser-dogfood'],
		})[0];
		if (!plugin) throw new Error('missing plugin');
		for (const filePath of [
			'/repos/app/src/main.ts',
			'/repos/rasputin/apps/web/src/hooks.client.ts',
		]) {
			const result = callPluginHook(plugin.transform, 'export {}\n', filePath);
			const code =
				result && typeof result === 'object' && 'code' in result ? String(result.code) : '';
			expect(code).not.toContain('virtual:rasputin-init');
			expect(code).not.toContain('virtual:rasputin-identity');
			expect(code).not.toContain('RasputinInit');
			expect(code).not.toContain('rasputin-browser-dogfood');
		}
	});

	test('prepends compile identity when the browser client entry loads', () => {
		const plugin = rasputin({
			...required,
			bootstrapImports: ['$lib/rasputin-browser-dogfood'],
		})[0];
		if (!plugin) throw new Error('missing plugin');
		const result = callPluginHook(
			plugin.transform,
			'export const RasputinInit = () => {}\n',
			'/repos/rasputin-javascript-sdk/packages/browser/src/index.ts',
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected browser client identity prepend');
		}
		expect(result.code).toContain("import 'virtual:rasputin-identity'");
		expect(result.code).toContain("import '$lib/rasputin-browser-dogfood'");
		expect(result.code).not.toContain('RasputinInit({');
	});

	test('writes local artifacts from generateBundle', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-art-'));
		const plugin = rasputin({ ...required, artifactsDir: directory })[0];
		if (!plugin) throw new Error('missing plugin');
		callPluginHook(
			plugin.generateBundle,
			{},
			{
				'app.js': {
					type: 'chunk',
					fileName: 'assets/app.js',
					code: 'function x(){}',
					map: { version: 3, file: 'app.js', sources: ['src/app.ts'], mappings: 'AAAA' },
				},
			},
			false,
		);
		const written: unknown = JSON.parse(readFileSync(join(directory, 'artifacts.json'), 'utf8'));
		if (!written || typeof written !== 'object' || !('schema_version' in written)) {
			throw new Error('invalid artifacts');
		}
		expect(written.schema_version).toBe(1);
		expect('classification' in written).toBe(true);
		expect('expressionSites' in written).toBe(true);
		if (!('debugImages' in written) || !Array.isArray(written.debugImages)) {
			throw new Error('missing debugImages');
		}
		const first = written.debugImages[0];
		if (!first || typeof first !== 'object' || !('debugId' in first)) {
			throw new Error('missing debugId');
		}
		if (typeof first.debugId !== 'string') throw new Error('debugId is not a string');
		expect(first.debugId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect('verificationFailed' in written && Array.isArray(written.verificationFailed)).toBe(true);
	});

	test('collects maps into artifacts and removes them from deployable output', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-maps-'));
		const plugin = rasputin({ ...required, artifactsDir: directory })[0];
		if (!plugin) throw new Error('missing plugin');
		const bundle = {
			'app.js': {
				type: 'chunk' as const,
				fileName: 'assets/app.js',
				code: 'function x(){}',
				map: {
					version: 3,
					file: 'app.js',
					sources: ['src/app.ts'],
					sourcesContent: ['export const x = 1\n'],
					mappings: 'AAAA',
				},
			},
			'assets/app.js.map': {
				type: 'asset' as const,
				fileName: 'assets/app.js.map',
				source: '{}',
			},
		};
		callPluginHook(plugin.generateBundle, {}, bundle, false);
		expect(bundle['assets/app.js.map']).toBeUndefined();
		expect(bundle['app.js']?.map).toBeNull();
		const written: unknown = JSON.parse(readFileSync(join(directory, 'artifacts.json'), 'utf8'));
		if (!written || typeof written !== 'object' || !('debugImages' in written)) {
			throw new Error('missing artifacts');
		}
		if (!Array.isArray(written.debugImages)) throw new Error('debugImages missing');
		expect(written.debugImages[0]).toEqual(
			expect.objectContaining({
				fileName: 'assets/app.js',
				map: { version: 3, file: 'app.js', sources: ['src/app.ts'], mappings: 'AAAA' },
			}),
		);
	});

	test('production generateBundle strips runtime names', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-prod-ids-'));
		const plugin = rasputin({
			...required,
			artifactsDir: directory,
			includeRuntimeNames: false,
		})[0];
		if (!plugin) throw new Error('missing plugin');
		const filePath = join(import.meta.dir, 'probe-app.ts');
		callPluginHook(plugin.transform, `export function checkout(id) { return id }\n`, filePath);
		const bundle = {
			'app.js': {
				type: 'chunk' as const,
				fileName: 'assets/app.js',
				code: 'globalThis.__RASPUTIN_BUILD_IDENTITIES__=`@@RASPUTIN_IDENTITIES@@`;',
				map: null,
			},
		};
		callPluginHook(plugin.generateBundle, {}, bundle, false);
		expect(bundle['app.js']?.code).toContain('[]');
		expect(bundle['app.js']?.code).not.toContain('checkout');
		expect(bundle['app.js']?.code).not.toContain('@@RASPUTIN_IDENTITIES@@');
		const written: unknown = JSON.parse(readFileSync(join(directory, 'artifacts.json'), 'utf8'));
		if (!written || typeof written !== 'object' || !('functions' in written)) {
			throw new Error('missing artifacts');
		}
		if (!Array.isArray(written.functions)) throw new Error('functions missing');
		expect(
			written.functions.some(
				(fn) => fn && typeof fn === 'object' && 'name' in fn && fn.name === 'checkout',
			),
		).toBe(true);
		expect('callSites' in written && Array.isArray(written.callSites)).toBe(true);
		expect(bundle['app.js']?.code).not.toContain('resultBinding');
		expect(bundle['app.js']?.code).not.toContain('argIdentifiers');
	});

	test('writes call-site and param metadata into artifacts, not the bundle', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-sites-'));
		const plugin = rasputin({
			...required,
			artifactsDir: directory,
			includeRuntimeNames: false,
		})[0];
		if (!plugin) throw new Error('missing plugin');
		const filePath = join(import.meta.dir, 'probe-app.ts');
		const source = `export async function submit(name, type) {
	const { errors } = validate(name, type);
	const response = await create(name);
	throw new Error('blocked');
	return response;
}
export function validate(name, type) { return { errors: {} } }
export async function create(name) { return { ok: name } }
`;
		const transformed = callPluginHook(plugin.transform, source, filePath);
		if (!transformed || typeof transformed !== 'object' || !('code' in transformed)) {
			throw new Error('transform returned nothing');
		}
		expect(transformed.code).not.toContain('resultBinding');
		callPluginHook(
			plugin.generateBundle,
			{},
			{
				'app.js': {
					type: 'chunk',
					fileName: 'assets/app.js',
					code: 'globalThis.__RASPUTIN_BUILD_IDENTITIES__=`@@RASPUTIN_IDENTITIES@@`;',
					map: null,
				},
			},
			false,
		);
		const written: unknown = JSON.parse(readFileSync(join(directory, 'artifacts.json'), 'utf8'));
		if (!written || typeof written !== 'object') throw new Error('invalid artifacts');
		if (!('callSites' in written) || !Array.isArray(written.callSites)) {
			throw new Error('missing callSites');
		}
		if (!('functions' in written) || !Array.isArray(written.functions)) {
			throw new Error('missing functions');
		}
		const submit = written.functions.find(
			(fn) => fn && typeof fn === 'object' && 'name' in fn && fn.name === 'submit',
		);
		expect(submit).toMatchObject({
			params: [
				{ kind: 'identifier', name: 'name' },
				{ kind: 'identifier', name: 'type' },
			],
		});
		expect(
			written.callSites.some(
				(site) =>
					site &&
					typeof site === 'object' &&
					'calleeName' in site &&
					site.calleeName === 'create' &&
					'resultBinding' in site &&
					site.resultBinding === 'response',
			),
		).toBe(true);
		expect(
			written.callSites.some(
				(site) =>
					site &&
					typeof site === 'object' &&
					'calleeName' in site &&
					site.calleeName === 'validate' &&
					'resultBinding' in site &&
					site.resultBinding === null,
			),
		).toBe(true);
		if (!('identities' in written) || !Array.isArray(written.identities)) {
			throw new Error('missing identities');
		}
		expect(
			written.identities.some(
				(identity) =>
					identity &&
					typeof identity === 'object' &&
					'compactId' in identity &&
					'functionId' in identity &&
					typeof identity.functionId === 'string' &&
					identity.functionId.startsWith('rf_'),
			),
		).toBe(true);
	});

	test('replaces the identity marker without shipping rf_ hashes', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-ids-'));
		const plugin = rasputin({ ...required, artifactsDir: directory })[0];
		if (!plugin) throw new Error('missing plugin');
		const filePath = join(import.meta.dir, 'probe-app.ts');
		callPluginHook(plugin.transform, `export function checkout(id) { return id }\n`, filePath);
		const bundle = {
			'app.js': {
				type: 'chunk' as const,
				fileName: 'assets/app.js',
				code: 'globalThis.__RASPUTIN_BUILD_IDENTITIES__=`@@RASPUTIN_IDENTITIES@@`;',
				map: null,
			},
		};
		callPluginHook(plugin.generateBundle, {}, bundle, false);
		expect(bundle['app.js']?.code).toContain('checkout');
		expect(bundle['app.js']?.code).toContain('"compactId"');
		expect(bundle['app.js']?.code).not.toContain('@@RASPUTIN_IDENTITIES@@');
		expect(bundle['app.js']?.code).not.toContain('rf_');
	});

	test('leaves public maps in place when the app requested them', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-public-maps-'));
		const plugin = rasputin({ ...required, artifactsDir: directory })[0];
		if (!plugin) throw new Error('missing plugin');
		expect(
			callPluginHook(
				plugin.config,
				{ build: { sourcemap: true } },
				{ command: 'build', mode: 'production' },
			),
		).toBeUndefined();
		const bundle = {
			'app.js': {
				type: 'chunk' as const,
				fileName: 'assets/app.js',
				code: 'function x(){}\n//# sourceMappingURL=app.js.map\n',
				map: { version: 3, file: 'app.js', sources: ['src/app.ts'], mappings: 'AAAA' },
			},
			'assets/app.js.map': {
				type: 'asset' as const,
				fileName: 'assets/app.js.map',
				source: '{}',
			},
		};
		callPluginHook(plugin.generateBundle, {}, bundle, false);
		expect(bundle['assets/app.js.map']).toBeDefined();
		expect(bundle['app.js']?.code).toContain('sourceMappingURL=app.js.map');
	});

	test('owns one compile id for runtime init and artifacts', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-id-'));
		const release = 'a39498e31207580763ebac2c752a82fdb30b133b';
		const [plugin, sveltePlugin] = rasputin({
			...required,
			artifactsDir: directory,
			release,
			buildId: 'b_explicit_test',
		});
		if (!plugin || !sveltePlugin) throw new Error('missing plugins');
		callPluginHook(plugin.configResolved, {
			root: directory,
			command: 'build',
			mode: 'production',
		});
		const identity = String(callPluginHook(plugin.load, 'virtual:rasputin-identity'));
		expect(identity).toContain('__RASPUTIN_BUILD_ID__ = "b_explicit_test"');
		expect(identity).not.toContain('RasputinInit');
		expect(identity).not.toContain('__RASPUTIN_RELEASE__');
		expect(identity).not.toContain('__RASPUTIN_ENVIRONMENT__');
		callPluginHook(sveltePlugin.configResolved, {
			root: directory,
			mode: 'production',
		});
		const afterSvelte = String(callPluginHook(plugin.load, 'virtual:rasputin-identity'));
		expect(afterSvelte).toContain('__RASPUTIN_BUILD_ID__ = "b_explicit_test"');
		callPluginHook(
			plugin.generateBundle,
			{},
			{
				'app.js': {
					type: 'chunk',
					fileName: 'assets/app.js',
					code: 'function x(){}',
					map: null,
				},
			},
			false,
		);
		const written: unknown = JSON.parse(readFileSync(join(directory, 'artifacts.json'), 'utf8'));
		if (!written || typeof written !== 'object') throw new Error('invalid artifacts');
		expect(written).toMatchObject({
			buildId: 'b_explicit_test',
			schema_version: 1,
		});
		expect(written).not.toHaveProperty('release');
	});

	test('generates a distinct compile id per plugin instance and ignores SHA overrides', () => {
		const sha = 'a39498e31207580763ebac2c752a82fdb30b133b';
		const first = String(callPluginHook(firstPlugin().load, 'virtual:rasputin-identity'));
		const second = String(callPluginHook(firstPlugin().load, 'virtual:rasputin-identity'));
		const compileId = (code: string) => {
			const match = code.match(/__RASPUTIN_BUILD_ID__ = "([^"]+)"/);
			if (!match?.[1]) throw new Error('missing compile id');
			return match[1];
		};
		expect(compileId(first)).toMatch(
			/^b_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
		);
		expect(compileId(first)).not.toBe(compileId(second));
		const shaPlugin = rasputin({ ...required, buildId: sha })[0];
		if (!shaPlugin) throw new Error('missing plugin');
		const ignored = String(callPluginHook(shaPlugin.load, 'virtual:rasputin-identity'));
		expect(compileId(ignored)).not.toBe(sha);
		expect(ignored).not.toContain(`__RASPUTIN_BUILD_ID__ = "${sha}"`);
	});

	test('vite serve never writes or uploads browser artifacts', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-serve-art-'));
		const requests: string[] = [];
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			requests.push(String(input));
			return Response.json({ ok: true }, { status: 201 });
		}) as typeof fetch;
		try {
			const plugin = rasputin({
				...required,
				artifactsDir: directory,
				buildId: 'b_serve_test',
				projectApiKey: 'rp_secret',
				apiUrl: 'http://localhost:3000',
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, {
				root: directory,
				command: 'serve',
				mode: 'development',
			});
			const unwatched: string[] = [];
			callPluginHook(plugin.configureServer, {
				watcher: {
					unwatch: (path: string) => {
						unwatched.push(path);
					},
				},
			});
			expect(unwatched).toEqual([directory]);
			expect(requests).toEqual([]);
			callPluginHook(
				plugin.transform,
				`export function checkout(id) { return id }\n`,
				join(import.meta.dir, 'probe-app.ts'),
			);
			callPluginHook(
				plugin.transform,
				`export function pay(amount) { return amount }\n`,
				join(import.meta.dir, 'route-page.ts'),
			);
			callPluginHook(
				plugin.transform,
				`export function checkout(id) { return id + 1 }\n`,
				join(import.meta.dir, 'probe-app.ts'),
			);
			expect(requests).toEqual([]);
			expect(existsSync(join(directory, 'artifacts.json'))).toBe(false);
			expect(
				callPluginHook<[{ file: string }], unknown>(plugin.handleHotUpdate, {
					file: join(directory, 'artifacts.json'),
				}),
			).toEqual([]);
			expect(
				callPluginHook<[{ file: string }], unknown>(plugin.handleHotUpdate, {
					file: join(import.meta.dir, 'probe-app.ts'),
				}),
			).toBeUndefined();
			callPluginHook(
				plugin.generateBundle,
				{},
				{
					'app.js': {
						type: 'chunk',
						fileName: 'assets/app.js',
						code: 'function x(){}',
						map: null,
					},
				},
				false,
			);
			expect(requests).toEqual([]);
			expect(existsSync(join(directory, 'artifacts.json'))).toBe(false);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});

	test('production generateBundle uploads the completed artifact once', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-build-upload-'));
		const bodies: Array<{ buildId?: string; replace?: boolean }> = [];
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			bodies.push(
				JSON.parse(String(init?.body ?? '{}')) as { buildId?: string; replace?: boolean },
			);
			return Response.json({ ok: true }, { status: 201 });
		}) as typeof fetch;
		try {
			const plugin = rasputin({
				...required,
				artifactsDir: directory,
				buildId: 'b_build_upload',
				projectApiKey: 'rp_secret',
				apiUrl: 'http://localhost:3000',
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, {
				root: directory,
				command: 'build',
				mode: 'production',
			});
			callPluginHook(
				plugin.transform,
				`export function checkout(id) { return id }\n`,
				join(import.meta.dir, 'probe-app.ts'),
			);
			callPluginHook(
				plugin.generateBundle,
				{},
				{
					'app.js': {
						type: 'chunk',
						fileName: 'assets/app.js',
						code: 'function x(){}',
						map: null,
					},
				},
				false,
			);
			expect(bodies).toEqual([
				expect.objectContaining({
					buildId: 'b_build_upload',
				}),
			]);
			expect(bodies[0]?.replace).toBeUndefined();
			expect(existsSync(join(directory, 'artifacts.json'))).toBe(true);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});

	test('SSR generateBundle does not publish browser artifacts', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-ssr-art-'));
		const requests: string[] = [];
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			requests.push(String(input));
			return Response.json({ ok: true }, { status: 201 });
		}) as typeof fetch;
		try {
			const plugin = rasputin({
				...required,
				artifactsDir: directory,
				buildId: 'b_ssr_test',
				projectApiKey: 'rp_secret',
				apiUrl: 'http://localhost:3000',
			})[0];
			if (!plugin) throw new Error('missing plugin');
			callPluginHook(plugin.configResolved, {
				root: directory,
				command: 'build',
				mode: 'production',
			});
			applyPluginHook(plugin.generateBundle, { environment: { name: 'ssr' } }, [
				{},
				{
					'app.js': {
						type: 'chunk',
						fileName: 'assets/app.js',
						code: 'function x(){}',
						map: null,
					},
				},
				false,
			]);
			expect(requests).toEqual([]);
			expect(existsSync(join(directory, 'artifacts.json'))).toBe(false);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});

	test('resolves compile identity as a virtual id and does not boot the client', () => {
		const plugin = firstPlugin();
		expect(callPluginHook<[string], unknown>(plugin.resolveId, 'virtual:rasputin-identity')).toBe(
			'\0virtual:rasputin-identity',
		);
		const identity = String(callPluginHook(plugin.load, '\0virtual:rasputin-identity'));
		expect(identity).toContain('__RASPUTIN_BUILD_ID__');
		expect(identity).not.toContain('RasputinInit');
	});

	test('instruments bundled dependencies with provenance-only helpers', () => {
		const plugin = firstPlugin();
		const filePath = '/repos/app/node_modules/@demo/api-client/index.js';
		const source = `
async function decode(r) { return r.json(); }
async function client(r) { return decode(r); }
export async function post(path, body) {
  const response = await fetch(path, { method: 'POST', body: JSON.stringify(body) });
  return client(response);
}
`;
		const result = callPluginHook(plugin.transform, source, filePath);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected provenance transform');
		}
		expect(result.code).toContain('__rasputinN');
		expect(result.code).toContain('__rasputinP');
		expect(result.code).toContain('__rasputinA');
		expect(result.code).toContain('__rasputinM');
		expect(result.code).not.toContain('.enter(');
		expect(result.code).not.toContain('__rasputinRegisterIdentities');
		expect(result.code).not.toContain('__rasputinO(');
	});

	test('does not provenance-transform dependency .svelte.js rune modules', () => {
		const plugin = firstPlugin();
		const source = `
export function box(initialValue) {
  let current = $state(initialValue);
  return { get current() { return current } };
}
function createDerivedMode() {
  const current = $derived.by(() => current);
  $effect(() => { current });
  $effect.pre(() => { current });
  return current;
}
`;
		expect(
			callPluginHook(
				plugin.transform,
				source,
				'/repos/app/node_modules/mode-watcher/dist/states.svelte.js',
			),
		).toBeUndefined();
	});

	test('skips dependency provenance when coverage is none', () => {
		const plugin = rasputin({ ...required, dependencyCoverage: 'none' })[0];
		if (!plugin) throw new Error('missing plugin');
		expect(
			callPluginHook(
				plugin.transform,
				`async function decode(r) { return r.json(); }\n`,
				'/repos/app/node_modules/@demo/api-client/index.js',
			),
		).toBeUndefined();
	});

	test('full dependency coverage emits recorder enters', () => {
		const plugin = rasputin({ ...required, dependencyCoverage: 'full' })[0];
		if (!plugin) throw new Error('missing plugin');
		const result = callPluginHook(
			plugin.transform,
			`async function decode(r) { return r.json(); }\n`,
			'/repos/app/node_modules/@demo/api-client/index.js',
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected full dependency transform');
		}
		expect(result.code).toContain('.enter(');
		expect(result.code).toContain('__rasputinRegisterIdentities');
	});

	test('does not invent a release when the required option is blank', () => {
		const plugin = rasputin({ release: '   ' })[0];
		if (!plugin) throw new Error('missing plugin');
		callPluginHook(plugin.configResolved, {
			root: join(import.meta.dir, '../..'),
			command: 'build',
			mode: 'production',
		});
		const identity = String(callPluginHook(plugin.load, 'virtual:rasputin-identity'));
		expect(identity).not.toContain('RasputinInit');
		expect(identity).not.toContain(required.release);
	});
});
