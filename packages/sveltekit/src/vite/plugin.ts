/**
 * Vite coordinator for SvelteKit SSR builds. Client bundles are not transformed.
 * The machine running Vite is not assumed to be the deployment runtime.
 */
import type { RasputinEnvironment } from '@rasputin-ai/core';
import type { Plugin } from 'vite';
import { decideSvelteSsrFunction, recognizeSvelteSsrModule } from '../compiler/ssr-policy';
import { normalizeExplicitCompileId } from './build-identity';
import { identifyBuildTarget } from './identify-environment';
import { isApplicationJsPath, isCompiledSveltePath } from './module-kind';
import { isRasputinSdkPath, normalizeModulePath } from './rasputin-sdk-path';
import { createTargetState, forgetModule } from './target-state';
import { instrumentServerModule } from './transform-module';
import {
	snapshotServerInstrumentationManifest,
	uploadServerBuildManifest,
} from './upload-build-artifacts';

export type RasputinSvelteKitViteOptions = {
	enabled?: boolean;
	onlyIfPathIncludes?: string[];
	release: string;
	/** Secret project API key used to upload the server instrumentation manifest. */
	projectApiKey?: string;
	apiUrl?: string;
	environment?: RasputinEnvironment;
	buildId?: string;
};

const environmentNameOf = (pluginThis: unknown): string | undefined => {
	if (!pluginThis || typeof pluginThis !== 'object') return undefined;
	const environment = Reflect.get(pluginThis, 'environment');
	if (!environment || typeof environment !== 'object') return undefined;
	const name = Reflect.get(environment, 'name');
	return typeof name === 'string' ? name : undefined;
};

const incomingMapOf = (pluginThis: unknown): unknown => {
	if (!pluginThis || typeof pluginThis !== 'object') return undefined;
	const getCombined = Reflect.get(pluginThis, 'getCombinedSourcemap');
	if (typeof getCombined !== 'function') return undefined;
	try {
		return getCombined.call(pluginThis);
	} catch {
		return undefined;
	}
};

export const rasputin = (options: RasputinSvelteKitViteOptions): Plugin[] => {
	if (options.enabled === false) return [];
	const release = options.release.trim();
	const server = createTargetState(normalizeExplicitCompileId(options.buildId) || undefined);

	let command: 'build' | 'serve' | 'unknown' = 'unknown';
	let configSsr: boolean | undefined;
	let keepPublicMaps = false;

	const identify = (pluginThis: unknown, ssr?: boolean) =>
		identifyBuildTarget({
			environmentName: environmentNameOf(pluginThis),
			ssr,
			configSsr,
		});

	const plugin: Plugin = {
		name: 'rasputin-sveltekit',
		enforce: 'pre',
		config(config) {
			const requested = config.build?.sourcemap;
			keepPublicMaps = requested === true || requested === 'inline';
			if (requested === false || keepPublicMaps) return undefined;
			// SvelteKit copies top-level build.sourcemap into its client Vite build.
			return { build: { sourcemap: 'hidden' } };
		},
		configResolved(config) {
			command =
				config.command === 'serve' || config.command === 'build' ? config.command : 'unknown';
			configSsr = typeof config.build?.ssr === 'boolean' ? config.build.ssr : undefined;
		},
		transform(code, id, transformOptions) {
			if (identify(this, transformOptions?.ssr) !== 'ssr') return undefined;
			const filePath = normalizeModulePath(id);
			if (!filePath || isRasputinSdkPath(filePath)) return undefined;
			if (!isApplicationJsPath(id, options.onlyIfPathIncludes)) return undefined;
			try {
				return instrumentServerModule(server, code, filePath, incomingMapOf(this));
			} catch {
				forgetModule(server, filePath);
				return undefined;
			}
		},
		async generateBundle() {
			if (identify(this) !== 'ssr' || command !== 'build') return;
			try {
				await uploadServerBuildManifest({
					manifest: snapshotServerInstrumentationManifest(server),
					release,
					projectApiKey: options.projectApiKey,
					apiUrl: options.apiUrl,
				});
			} catch {
				console.warn(
					'[rasputin] instrumentation manifest upload failed; the build still succeeded',
				);
			}
		},
		handleHotUpdate(ctx) {
			const filePath = normalizeModulePath(ctx.file);
			if (filePath) forgetModule(server, filePath);
			return undefined;
		},
	};

	Reflect.set(plugin, 'applyToEnvironment', (environmentRef: { name: string }) => {
		return environmentRef.name === 'ssr';
	});

	const sveltePlugin: Plugin = {
		name: 'rasputin-sveltekit-svelte',
		enforce: 'post',
		transform: {
			order: 'post',
			handler(code, id, transformOptions) {
				if (identify(this, transformOptions?.ssr) !== 'ssr') return undefined;
				if (!isCompiledSveltePath(id, options.onlyIfPathIncludes)) return undefined;
				const filePath = normalizeModulePath(id);
				if (!filePath || isRasputinSdkPath(filePath)) return undefined;
				if (!recognizeSvelteSsrModule(code, filePath)) return undefined;
				try {
					return instrumentServerModule(
						server,
						code,
						filePath,
						incomingMapOf(this),
						decideSvelteSsrFunction,
					);
				} catch {
					forgetModule(server, filePath);
					return undefined;
				}
			},
		},
	};

	Reflect.set(sveltePlugin, 'applyToEnvironment', (environmentRef: { name: string }) => {
		return environmentRef.name === 'ssr';
	});

	const stripClientMaps: Plugin = {
		name: 'rasputin-sveltekit-client-maps',
		apply: 'build',
		enforce: 'post',
		generateBundle(_output, bundle) {
			if (keepPublicMaps || identify(this) === 'ssr') return;
			for (const [fileName, item] of Object.entries(bundle)) {
				if (fileName.endsWith('.map')) {
					Reflect.deleteProperty(bundle, fileName);
					continue;
				}
				if (item.type !== 'chunk') continue;
				item.code = item.code.replace(/\n\/\/# sourceMappingURL=[^\n]+/g, '\n');
				item.map = null;
			}
		},
	};

	Reflect.set(stripClientMaps, 'applyToEnvironment', (environmentRef: { name: string }) => {
		return environmentRef.name !== 'ssr';
	});

	return [plugin, sveltePlugin, stripClientMaps];
};
