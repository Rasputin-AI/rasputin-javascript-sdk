/**
 * One Vite coordinator for SvelteKit client and SSR builds.
 * It does not install `@rasputin-ai/browser/vite`. Identities and artifacts
 * stay isolated per target. The machine running Vite is not assumed to be
 * the deployment runtime.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';
import { svelteClientPolicy } from '../compiler/client-policy';
import { decideSvelteSsrFunction, recognizeSvelteSsrModule } from '../compiler/ssr-policy';
import { normalizeExplicitCompileId } from './build-identity';
import { type IdentifiedBuildTarget, identifyBuildTarget } from './identify-environment';
import {
	isApplicationJsPath,
	isBrowserClientEntry,
	isCompiledSveltePath,
	isServerOnlyPath,
} from './module-kind';
import { persistClientArtifacts, persistServerManifest } from './persist-artifacts';
import { isRasputinSdkPath, normalizeModulePath } from './rasputin-sdk-path';
import { createTargetState, forgetModule, type TargetState } from './target-state';
import { instrumentClientModule, instrumentServerModule } from './transform-module';
import {
	BUILD_IDENTITIES_MARKER,
	BUILD_STATS_MARKER,
	clientIdentitySource,
	isVirtualIdentityId,
	RESOLVED_VIRTUAL_IDENTITY_ID,
	VIRTUAL_IDENTITY_ID,
} from './virtual-identity';

export type RasputinSvelteKitViteOptions = {
	enabled?: boolean;
	artifactsDir?: string;
	onlyIfPathIncludes?: string[];
	release: string;
	environment?: string;
	buildId?: string;
	serverBuildId?: string;
	includeRuntimeNames?: boolean;
};

const contentDebugId = (source: string): string => {
	const hex = createHash('sha256').update(source).digest('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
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

const isArtifactsPath = (filePath: string, directory: string) => {
	const file = filePath.replaceAll('\\', '/');
	const root = directory.replaceAll('\\', '/');
	return file === root || file.startsWith(`${root}/`);
};

export const rasputin = (options: RasputinSvelteKitViteOptions): Plugin[] => {
	if (options.enabled === false) return [];
	const release = options.release.trim();

	const client = createTargetState(
		'client',
		normalizeExplicitCompileId(options.buildId) || undefined,
	);

	const server = createTargetState(
		'ssr',
		normalizeExplicitCompileId(options.serverBuildId) || undefined,
	);

	const stateFor = (target: IdentifiedBuildTarget): TargetState | undefined => {
		if (target === 'client') return client;
		if (target === 'ssr') return server;
		return undefined;
	};

	let artifactsDir = options.artifactsDir;
	let command: 'build' | 'serve' | 'unknown' = 'unknown';
	let configSsr: boolean | undefined;
	let includeRuntimeNames = options.includeRuntimeNames ?? true;
	let keepPublicMaps = false;

	const identify = (pluginThis: unknown, ssr?: boolean): IdentifiedBuildTarget =>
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
			return { build: { sourcemap: 'hidden' } };
		},
		configResolved(config) {
			artifactsDir = options.artifactsDir ?? resolve(config.root, '.rasputin');
			command =
				config.command === 'serve' || config.command === 'build' ? config.command : 'unknown';
			configSsr = typeof config.build?.ssr === 'boolean' ? config.build.ssr : undefined;
			includeRuntimeNames =
				options.includeRuntimeNames ?? (config.command !== 'build' || config.mode !== 'production');
		},
		configureServer(vite) {
			if (artifactsDir) vite.watcher?.unwatch?.(artifactsDir);
		},
		resolveId(id) {
			if (isVirtualIdentityId(id)) return RESOLVED_VIRTUAL_IDENTITY_ID;
			return undefined;
		},
		load(id) {
			if (!isVirtualIdentityId(id)) return undefined;
			if (identify(this) !== 'client') return 'export {};';
			return clientIdentitySource({
				buildId: client.buildId,
				release,
				environment: options.environment,
			});
		},
		transform(code, id, transformOptions) {
			const target = identify(this, transformOptions?.ssr);
			if (target === 'unknown') return undefined;
			const filePath = normalizeModulePath(id);
			if (!filePath) return undefined;
			const state = stateFor(target);
			try {
				let next = code;
				if (target === 'client' && isBrowserClientEntry(filePath)) {
					next = `import '${VIRTUAL_IDENTITY_ID}';\n${code}`;
				}
				if (isRasputinSdkPath(filePath)) {
					return next === code ? undefined : { code: next };
				}
				if (target === 'client' && isServerOnlyPath(filePath)) {
					return next === code ? undefined : { code: next };
				}
				if (!isApplicationJsPath(id, options.onlyIfPathIncludes)) {
					return next === code ? undefined : { code: next };
				}
				if (!state) return next === code ? undefined : { code: next };
				const incomingMap = incomingMapOf(this);
				const transformed =
					target === 'client'
						? instrumentClientModule(state, next, filePath, incomingMap, includeRuntimeNames)
						: instrumentServerModule(state, next, filePath, incomingMap);
				if (!transformed) return next === code ? undefined : { code: next };
				return transformed;
			} catch {
				if (state) forgetModule(state, filePath);
				return undefined;
			}
		},
		generateBundle(_output, bundle) {
			const target = identify(this);
			if (target === 'unknown') return;
			if (target === 'ssr') {
				if (command !== 'serve' && artifactsDir) {
					try {
						persistServerManifest(artifactsDir, server, release);
					} catch {
						// Artifact I/O must not fail the application build.
					}
				}
				return;
			}
			const identitiesJson = includeRuntimeNames ? JSON.stringify(client.identities) : '[]';
			const statsJson = JSON.stringify({
				functions: client.functions.size,
				verificationFailed: client.verificationFailed.size,
			});
			const debugImages: Array<{ debugId: string; fileName: string; map: unknown }> = [];
			for (const [fileName, item] of Object.entries(bundle)) {
				if (!keepPublicMaps && fileName.endsWith('.map')) {
					Reflect.deleteProperty(bundle, fileName);
					continue;
				}
				if (item.type !== 'chunk') continue;
				const debugId = contentDebugId(item.code);
				item.code = item.code.replaceAll(
					new RegExp(`[\`"']${BUILD_IDENTITIES_MARKER}[\`"']`, 'g'),
					identitiesJson,
				);
				item.code = item.code.replaceAll(
					new RegExp(`[\`"']${BUILD_STATS_MARKER}[\`"']`, 'g'),
					statsJson,
				);
				item.code = `${item.code.replace(/\n?$/, '\n')}//# debugId=${debugId}\n`;
				if (!keepPublicMaps) {
					item.code = item.code.replace(/\n\/\/# sourceMappingURL=[^\n]+/g, '\n');
					item.map = null;
				}
				debugImages.push({ debugId, fileName: item.fileName, map: item.map ?? null });
			}
			if (command !== 'serve' && artifactsDir) {
				try {
					persistClientArtifacts(artifactsDir, client, release, debugImages);
				} catch {
					// Artifact I/O must not fail the application build.
				}
			}
		},
		handleHotUpdate(ctx) {
			if (artifactsDir && isArtifactsPath(ctx.file, artifactsDir)) return [];
			const filePath = normalizeModulePath(ctx.file);
			if (filePath) {
				forgetModule(client, filePath);
				forgetModule(server, filePath);
			}
			return undefined;
		},
	};

	Reflect.set(plugin, 'applyToEnvironment', (environmentRef: { name: string }) => {
		return environmentRef.name === 'client' || environmentRef.name === 'ssr';
	});

	const sveltePlugin: Plugin = {
		name: 'rasputin-sveltekit-svelte',
		enforce: 'post',
		transform: {
			order: 'post',
			handler(code, id, transformOptions) {
				const target = identify(this, transformOptions?.ssr);
				if (target === 'unknown') return undefined;
				if (!isCompiledSveltePath(id, options.onlyIfPathIncludes)) return undefined;
				const filePath = normalizeModulePath(id);
				if (!filePath || isRasputinSdkPath(filePath)) return undefined;
				const state = stateFor(target);
				if (!state) return undefined;
				try {
					const incomingMap = incomingMapOf(this);
					if (target === 'client') {
						return instrumentClientModule(
							state,
							code,
							filePath,
							incomingMap,
							includeRuntimeNames,
							svelteClientPolicy,
						);
					}
					if (!recognizeSvelteSsrModule(code, filePath)) return undefined;
					return instrumentServerModule(
						state,
						code,
						filePath,
						incomingMap,
						decideSvelteSsrFunction,
					);
				} catch {
					forgetModule(state, filePath);
					return undefined;
				}
			},
		},
	};

	Reflect.set(sveltePlugin, 'applyToEnvironment', (environmentRef: { name: string }) => {
		return environmentRef.name === 'client' || environmentRef.name === 'ssr';
	});

	return [plugin, sveltePlugin];
};
