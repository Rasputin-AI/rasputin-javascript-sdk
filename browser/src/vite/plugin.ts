/**
 * Vite / SvelteKit integration.
 *
 * Owns plugin lifecycle, client-vs-SSR gating, compact identity injection,
 * build identity, and artifact write/upload. The compiler itself is
 * `instrumentBrowserSource`.
 */
import { isAbsolute, relative, resolve } from 'node:path';
import type {
	DependencyCoverage,
	ExactTransformMap,
	ExpressionSite,
	FunctionClassification,
	InstrumentationManifestDelta,
	RawManifestCallSite,
	RawManifestDestructure,
} from '@rasputin-ai/instrumentation';
import {
	coverageForModule,
	createSourceMapLocationMapper,
	instrumentBrowserSource,
	instrumentProvenanceSource,
	isSvelteCompiledPath,
} from '@rasputin-ai/instrumentation';
import type { Plugin } from 'vite';
import {
	type ArtifactCallSite,
	type ArtifactDestructure,
	contentDebugId,
	type LocalArtifacts,
	type ManifestFunction,
	type ProvenanceBuildStats,
	summarizeClassification,
	writeLocalArtifacts,
} from './artifacts';
import { createBrowserCompileId, normalizeExplicitCompileId } from './resolve-build-identity';
import { uploadBrowserArtifacts } from './upload-browser-artifacts';

export type RasputinViteOptions = {
	enabled?: boolean;
	/** Local compile-artifact directory. Defaults to `<root>/.rasputin`. */
	artifactsDir?: string;
	/** Only instrument modules whose id includes one of these path segments. */
	onlyIfPathIncludes?: string[];
	/** Extra imports prepended to instrumented modules. Used by tests. */
	bootstrapImports?: string[];
	/**
	 * Public project DSN. Prefer `VITE_RASPUTIN_DSN`.
	 * Never pass a secret project API key here.
	 */
	dsn?: string;
	/**
	 * Where the error happened — e.g. `production`, `staging`.
	 * Injected into required `RasputinInit` `environment`. Blank leaves the SDK inert.
	 */
	environment: string;
	/**
	 * Source/deployment revision, usually a Git SHA.
	 * Injected into required `RasputinInit` `release` and the BrowserArtifact.
	 * Not the browser compilation identity. Blank leaves the SDK inert.
	 */
	release: string;
	/**
	 * Exact browser compilation identity. Generated automatically.
	 * Override only for tests; the caller then owns uniqueness.
	 */
	buildId?: string;
	/** Secret project API key used by the plugin to upload artifacts. Never injected into the browser. */
	projectApiKey?: string;
	apiUrl?: string;
	/** When false, skip artifact upload. Default true. */
	uploadArtifacts?: boolean;
	/** Keep human-readable names in the bundle. Default: Vite serve / non-production. */
	includeRuntimeNames?: boolean;
	/** When false, instrument but do not send events. Used by local fixtures. */
	ingest?: boolean;
	/**
	 * How bundled `node_modules` / Vite dep chunks are instrumented.
	 * Default `provenance`: identity-only JSON/async helpers, invisible in replay.
	 */
	dependencyCoverage?: DependencyCoverage;
};

const isServerModule = (path: string) =>
	path.includes('.server.') ||
	path.endsWith('+server.ts') ||
	path.endsWith('+server.js') ||
	path.includes('/hooks.server.');

const isRasputinSdkModule = (path: string) =>
	path.includes('/@rasputin-ai/') ||
	path.includes('/recorder/src/') ||
	path.includes('/recorder/dist/') ||
	path.includes('/instrumentation/src/') ||
	path.includes('/instrumentation/dist/') ||
	path.includes('/browser/src/') ||
	path.includes('/browser/dist/') ||
	path.includes('/core/src/') ||
	path.includes('/core/dist/') ||
	path.includes('/node/src/') ||
	path.includes('/elysia/src/');

const isRasputinBrowserRuntimeSource = (code: string) =>
	code.includes('rasputin.browser.client.v1');

// .svelte.js still contains runes. Wrapping those calls breaks Svelte compile.
const isJsModulePath = (path: string) =>
	/\.[cm]?[jt]sx?$/.test(path) && !isSvelteCompiledPath(path);

const MAX_PROVENANCE_SOURCE_CHARS = 1_500_000;

const countToken = (code: string, token: string): number => {
	let count = 0;
	let from = 0;
	while (true) {
		const at = code.indexOf(token, from);
		if (at === -1) return count;
		count += 1;
		from = at + token.length;
	}
};

const isApplicationModule = (id: string, onlyIfPathIncludes?: string[]) => {
	const path = id.split('?')[0]?.replaceAll('\\', '/') ?? '';
	if (!path) return false;
	if (path.includes('/node_modules/')) return false;
	if (path.includes('\0')) return false;
	if (isRasputinSdkModule(path)) return false;
	if (path.includes('virtual:rasputin')) return false;
	if (isSvelteCompiledPath(path)) return false;
	if (isServerModule(path)) return false;
	if (onlyIfPathIncludes && onlyIfPathIncludes.length > 0) {
		if (!onlyIfPathIncludes.some((segment) => path.includes(segment.replaceAll('\\', '/')))) {
			return false;
		}
	}
	return /\.[cm]?[jt]sx?$/.test(path);
};

const recoveredWindowsPath = (filePath: string): string => {
	const path = filePath.replaceAll('\\', '/');
	const parts = path.split(/(?=[A-Za-z]:\/)/);
	return parts.length > 1 ? (parts.at(-1) ?? path) : path;
};

const artifactSourcePath = (filePath: string, projectRoot: string) => {
	const recovered = recoveredWindowsPath(filePath);
	if (projectRoot && (isAbsolute(recovered) || /^[A-Za-z]:\//.test(recovered))) {
		return relative(projectRoot, recovered).replaceAll('\\', '/');
	}
	return recovered.replace(/^\.\//, '');
};

const toArtifactCallSite = (
	site: RawManifestCallSite,
	projectRoot: string,
	packageName: string | null,
): ArtifactCallSite => ({
	callerFunctionId: site.callerFunctionId,
	calleeName: site.calleeName,
	calleeText: site.calleeText,
	packageName,
	packageRelativePath: artifactSourcePath(site.filePath, projectRoot),
	line: site.line,
	column: site.column,
	endLine: site.endLine,
	endColumn: site.endColumn,
	resultBinding: site.resultBinding,
	argIdentifiers: site.argIdentifiers,
});

const toArtifactDestructure = (
	destructure: RawManifestDestructure,
	projectRoot: string,
	packageName: string | null,
): ArtifactDestructure => ({
	callerFunctionId: destructure.callerFunctionId,
	sourceParam: destructure.sourceParam,
	packageName,
	packageRelativePath: artifactSourcePath(destructure.filePath, projectRoot),
	line: destructure.line,
	column: destructure.column,
	binding: destructure.binding,
});

const isCompiledSvelteModule = (id: string, onlyIfPathIncludes?: string[]) => {
	const [filePath, query] = id.split('?');
	const path = filePath?.replaceAll('\\', '/') ?? '';
	if (!isSvelteCompiledPath(path)) return false;
	if (path.includes('/node_modules/')) return false;
	if (path.includes('\0')) return false;
	if (query?.includes('type=style') || query?.includes('type=preprocessed')) return false;
	if (isServerModule(path)) return false;
	if (onlyIfPathIncludes && onlyIfPathIncludes.length > 0) {
		if (!onlyIfPathIncludes.some((segment) => path.includes(segment.replaceAll('\\', '/')))) {
			return false;
		}
	}
	return true;
};

const classificationById = (classifications: FunctionClassification[]) => {
	const found = new Map<string, FunctionClassification>();
	for (const item of classifications) found.set(item.functionId, item);
	return found;
};

const toManifestFunctions = (
	delta: InstrumentationManifestDelta,
	classifications: FunctionClassification[],
	identities: Array<{
		functionId: string;
		moduleIndex: number;
		planIndex: number;
		siteId?: number;
	}>,
): ManifestFunction[] => {
	const classified = classificationById(classifications);
	const indexed = new Map(identities.map((item) => [item.functionId, item]));
	return delta.functions.map((fn) => {
		const match = classified.get(fn.functionId);
		const index = indexed.get(fn.functionId);
		return {
			functionId: fn.functionId,
			name: fn.name,
			packageName: fn.plan[2],
			packageRelativePath: fn.plan[3],
			line: fn.plan[4],
			column: fn.plan[5],
			endLine: fn.endLine,
			endColumn: fn.endColumn,
			params: fn.params,
			filePath: fn.filePath,
			captureClass: match?.captureClass ?? 'full',
			captureReason: match?.captureReason ?? 'unclassified-default',
			...(index ? { moduleIndex: index.moduleIndex, planIndex: index.planIndex } : {}),
			...(index?.siteId === undefined ? {} : { siteId: index.siteId }),
		};
	});
};

const publicDsn = (value: string | undefined): string => {
	return (value ?? process.env.VITE_RASPUTIN_DSN ?? '').trim();
};

const VIRTUAL_INIT_ID = 'virtual:rasputin-init';
const RESOLVED_VIRTUAL_INIT_ID = `\0${VIRTUAL_INIT_ID}`;

const isVirtualInitId = (id: string) => id === VIRTUAL_INIT_ID || id === RESOLVED_VIRTUAL_INIT_ID;

const isArtifactsPath = (filePath: string, directory: string) => {
	const file = filePath.replaceAll('\\', '/');
	const root = directory.replaceAll('\\', '/');
	return file === root || file.startsWith(`${root}/`);
};

export const rasputin = (options: RasputinViteOptions): Plugin[] => {
	if (options.enabled === false) return [];
	const functions = new Map<string, ManifestFunction>();
	const callSites = new Map<string, ArtifactCallSite>();
	const destructures = new Map<string, ArtifactDestructure>();
	const BUILD_IDENTITIES_MARKER = '@@RASPUTIN_IDENTITIES@@';
	const BUILD_STATS_MARKER = '@@RASPUTIN_STATS@@';
	const runtimeIdentities: Array<{
		compactId: string;
		functionId: string;
		name: string;
		captureClass: ManifestFunction['captureClass'];
		packageRelativePath: string | null;
		line: number | null;
		column: number | null;
		siteId?: number;
		moduleIndex: number;
		planIndex: number;
	}> = [];
	const expressionSites = new Map<string, ExpressionSite>();
	const verificationFailed = new Set<string>();
	// Build-local counters. Only valid under this plugin instance's buildId.
	const emitIds = { value: 1 };
	const reactiveIds = { value: 1 };
	let nextModuleIndex = 0;
	let artifactsDir = options.artifactsDir;
	// One compile id for this plugin instance, shared by init injection and artifacts.
	const identity = {
		buildId: normalizeExplicitCompileId(options.buildId) || createBrowserCompileId(),
		release: options.release.trim(),
	};
	const environment = options.environment.trim();
	let projectRoot = '';
	let keepPublicMaps = false;
	let includeRuntimeNames = options.includeRuntimeNames ?? true;
	let command: 'build' | 'serve' | 'unknown' = 'unknown';
	const dependencyCoverage: DependencyCoverage = options.dependencyCoverage ?? 'provenance';
	const provenanceStats: ProvenanceBuildStats = {
		modules: 0,
		functionWraps: 0,
		awaitWraps: 0,
		callWraps: 0,
		skippedComplexCall: 0,
		n: 0,
		p: 0,
		a: 0,
		m: 0,
	};

	const snapshotArtifacts = (debugImages: LocalArtifacts['debugImages'] = []): LocalArtifacts => {
		const manifestFunctions = [...functions.values()];
		const sites = [...expressionSites.values()];
		return {
			schema_version: 1,
			buildId: identity.buildId,
			functions: manifestFunctions,
			identities: runtimeIdentities.map((item) => {
				const match = manifestFunctions.find(
					(fn) => fn.moduleIndex === item.moduleIndex && fn.planIndex === item.planIndex,
				);
				return {
					...item,
					functionId: match?.functionId ?? item.functionId,
				};
			}),
			callSites: [...callSites.values()],
			destructures: [...destructures.values()],
			expressionSites: sites,
			classification: summarizeClassification(manifestFunctions, sites),
			debugImages,
			verificationFailed: [...verificationFailed],
			provenance: { ...provenanceStats },
		};
	};

	const persistArtifacts = (input: {
		debugImages?: LocalArtifacts['debugImages'];
		upload?: boolean;
		replace?: boolean;
	}) => {
		if (!artifactsDir) return;
		const artifacts = snapshotArtifacts(input.debugImages ?? []);
		writeLocalArtifacts(artifactsDir, artifacts);
		if (!input.upload || options.uploadArtifacts === false) return;
		void uploadBrowserArtifacts({
			artifacts,
			release: identity.release,
			projectApiKey: options.projectApiKey,
			apiUrl: options.apiUrl,
			replace: input.replace === true,
		});
	};

	const recordInstrumented = (
		code: string,
		filePath: string,
		original: string,
		incomingMap?: unknown,
	): { code: string; map: (ExactTransformMap & { names: string[] }) | null } | undefined => {
		const instrumented = instrumentBrowserSource(
			code,
			filePath,
			emitIds,
			reactiveIds,
			nextModuleIndex++,
			{
				includePlans: includeRuntimeNames,
				mapLocation: createSourceMapLocationMapper(filePath, incomingMap),
			},
		);
		if (instrumented.verificationFailed) {
			verificationFailed.add(filePath);
			return code === original ? undefined : { code: original, map: null };
		}
		if (instrumented.delta) {
			const nextFunctions = toManifestFunctions(
				instrumented.delta,
				instrumented.classifications,
				instrumented.identities,
			);
			for (const fn of nextFunctions) functions.set(fn.functionId, fn);
			const packageNameOf = (functionId: string) => functions.get(functionId)?.packageName ?? null;
			for (const site of instrumented.delta.callSites) {
				const artifact = toArtifactCallSite(
					site,
					projectRoot,
					packageNameOf(site.callerFunctionId),
				);
				callSites.set(
					`${site.callerFunctionId}:${site.line}:${site.column}:${site.calleeName}`,
					artifact,
				);
			}
			for (const destructure of instrumented.delta.destructures) {
				destructures.set(
					`${destructure.callerFunctionId}:${destructure.line}:${destructure.column}:${destructure.sourceParam}`,
					toArtifactDestructure(
						destructure,
						projectRoot,
						packageNameOf(destructure.callerFunctionId),
					),
				);
			}
		}
		const moduleIdentities = instrumented.identities.map((identity) => ({
			compactId: identity.compactId,
			functionId: identity.compactId,
			name: identity.name,
			captureClass: identity.captureClass,
			packageRelativePath: projectRoot ? artifactSourcePath(identity.filePath, projectRoot) : null,
			line: identity.line,
			column: identity.column,
			...(identity.siteId === undefined ? {} : { siteId: identity.siteId }),
			moduleIndex: identity.moduleIndex,
			planIndex: identity.planIndex,
		}));
		for (const identity of moduleIdentities) runtimeIdentities.push(identity);
		for (const site of instrumented.sites) {
			expressionSites.set(site.siteId, site);
		}
		if (!instrumented.delta && instrumented.sites.length === 0 && instrumented.code === code) {
			return code === original ? undefined : { code, map: null };
		}
		const source = projectRoot
			? relative(projectRoot, filePath).replaceAll('\\', '/')
			: filePath.replaceAll('\\', '/');
		const map = instrumented.map
			? {
					...instrumented.map,
					file: source,
					sources: [source],
					names: instrumented.map.names ?? [],
				}
			: null;
		let nextCode = instrumented.code;
		if (includeRuntimeNames && moduleIdentities.length > 0) {
			nextCode = `${nextCode}\n;globalThis.__rasputinRegisterIdentities?.(${JSON.stringify(moduleIdentities)});`;
		}
		return { code: nextCode, map };
	};

	const recordProvenance = (
		code: string,
		filePath: string,
		original: string,
	): { code: string; map: (ExactTransformMap & { names: string[] }) | null } | undefined => {
		if (code.length > MAX_PROVENANCE_SOURCE_CHARS) {
			return code === original ? undefined : { code: original, map: null };
		}
		const instrumented = instrumentProvenanceSource(code, filePath);
		if (instrumented.verificationFailed) {
			verificationFailed.add(filePath);
			return code === original ? undefined : { code: original, map: null };
		}
		if (instrumented.code === code) {
			return code === original ? undefined : { code, map: null };
		}
		provenanceStats.modules += 1;
		provenanceStats.functionWraps += instrumented.functionWraps;
		provenanceStats.awaitWraps += instrumented.awaitWraps;
		provenanceStats.callWraps += instrumented.callWraps;
		provenanceStats.skippedComplexCall += instrumented.provenanceSkippedComplexCall;
		provenanceStats.n += countToken(instrumented.code, '__rasputinN(');
		provenanceStats.p += countToken(instrumented.code, '__rasputinP(');
		provenanceStats.a += countToken(instrumented.code, '__rasputinA(');
		provenanceStats.m += countToken(instrumented.code, '__rasputinM(');
		const source = projectRoot
			? relative(projectRoot, filePath).replaceAll('\\', '/')
			: filePath.replaceAll('\\', '/');
		const map = instrumented.map
			? {
					...instrumented.map,
					file: source,
					sources: [source],
					names: instrumented.map.names ?? [],
				}
			: null;
		return { code: instrumented.code, map };
	};

	const plugin: Plugin = {
		name: 'rasputin-browser',
		enforce: 'pre',
		config(config) {
			const requested = config.build?.sourcemap;
			keepPublicMaps = requested === true || requested === 'inline';
			if (requested === false || keepPublicMaps) return undefined;
			return {
				build: {
					sourcemap: 'hidden',
				},
			};
		},
		configResolved(config) {
			artifactsDir = options.artifactsDir ?? resolve(config.root, '.rasputin');
			projectRoot = config.root;
			command =
				config.command === 'serve' || config.command === 'build' ? config.command : 'unknown';
			includeRuntimeNames =
				options.includeRuntimeNames ?? (config.command !== 'build' || config.mode !== 'production');
		},
		configureServer(server) {
			if (artifactsDir) server.watcher?.unwatch?.(artifactsDir);
		},
		resolveId(id) {
			if (isVirtualInitId(id)) return RESOLVED_VIRTUAL_INIT_ID;
			return undefined;
		},
		load(id) {
			if (!isVirtualInitId(id)) return undefined;
			const dsn = publicDsn(options.dsn);
			const ingest = options.ingest !== false;
			return `import { RasputinInit } from '@rasputin-ai/browser';
globalThis.__RASPUTIN_BUILD_ID__ = ${JSON.stringify(identity.buildId)};
globalThis.__RASPUTIN_RELEASE__ = ${JSON.stringify(identity.release)};
globalThis.__RASPUTIN_ENVIRONMENT__ = ${JSON.stringify(environment)};
globalThis.__RASPUTIN_DSN__ = ${JSON.stringify(dsn)};
globalThis.__RASPUTIN_BUILD_IDENTITIES__ = globalThis.__RASPUTIN_BUILD_IDENTITIES__ ?? "${BUILD_IDENTITIES_MARKER}";
globalThis.__RASPUTIN_BUILD_STATS__ = globalThis.__RASPUTIN_BUILD_STATS__ ?? "${BUILD_STATS_MARKER}";
RasputinInit({
	dsn: ${JSON.stringify(dsn)},
	environment: ${JSON.stringify(environment)},
	release: ${JSON.stringify(identity.release)},
	buildId: ${JSON.stringify(identity.buildId)},
	ingest: ${ingest ? 'true' : 'false'},
	identities: globalThis.__RASPUTIN_BUILD_IDENTITIES__,
});
`;
		},
		transform(code, id, transformOptions) {
			if (transformOptions?.ssr) return undefined;
			const filePath = id.split('?')[0];
			if (!filePath) return undefined;
			const normalized = filePath.replaceAll('\\', '/');
			let next = code;
			if (normalized.endsWith('/src/main.ts') || normalized.endsWith('/hooks.client.ts')) {
				const extras = (options.bootstrapImports ?? [])
					.map((moduleId) => `import '${moduleId}';`)
					.join('\n');
				next = `import 'virtual:rasputin-init';\n${extras}${extras ? '\n' : ''}${code}`;
			}
			if (isRasputinBrowserRuntimeSource(next)) {
				return next === code ? undefined : { code: next, map: null };
			}
			if (isServerModule(normalized)) {
				return next === code ? undefined : { code: next, map: null };
			}
			const coverage = coverageForModule(normalized, { dependencyCoverage });
			if (coverage === 'none') {
				return next === code ? undefined : { code: next, map: null };
			}
			if (coverage === 'provenance') {
				if (!isJsModulePath(normalized)) {
					return next === code ? undefined : { code: next, map: null };
				}
				return recordProvenance(next, filePath, code);
			}
			if (!isApplicationModule(id, options.onlyIfPathIncludes)) {
				if (dependencyCoverage === 'full' && isJsModulePath(normalized)) {
					return recordInstrumented(next, filePath, code);
				}
				return next === code ? undefined : { code: next, map: null };
			}
			return recordInstrumented(next, filePath, code);
		},
		generateBundle(_output, bundle) {
			const environmentName =
				this && typeof this === 'object' ? Reflect.get(this, 'environment') : undefined;
			const name =
				environmentName && typeof environmentName === 'object'
					? Reflect.get(environmentName, 'name')
					: undefined;
			if (name === 'ssr') return;
			const debugImages: LocalArtifacts['debugImages'] = [];
			const identitiesJson = includeRuntimeNames ? JSON.stringify(runtimeIdentities) : '[]';
			const classification = summarizeClassification(
				[...functions.values()],
				[...expressionSites.values()],
			);
			const statsJson = JSON.stringify({
				functions: functions.size,
				full: classification.full,
				structure: classification.structure,
				skip: classification.skip,
				reactiveSparse: classification.reactiveSparse,
				verificationFailed: verificationFailed.size,
				provenanceModules: provenanceStats.modules,
				provenanceN: provenanceStats.n,
				provenanceP: provenanceStats.p,
				provenanceA: provenanceStats.a,
				provenanceM: provenanceStats.m,
				dependencyCoverage,
			});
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
				}
				debugImages.push({
					debugId,
					fileName: item.fileName,
					map: item.map ?? null,
				});
				if (!keepPublicMaps) item.map = null;
			}
			if (command !== 'serve') {
				// Writing during serve retriggers Vite's watcher and can full-reload the page.
				persistArtifacts({
					debugImages,
					upload: command === 'build',
				});
			}
		},
		handleHotUpdate(ctx) {
			if (artifactsDir && isArtifactsPath(ctx.file, artifactsDir)) return [];
			return undefined;
		},
	};

	Reflect.set(plugin, 'applyToEnvironment', (environmentRef: { name: string }) => {
		return environmentRef.name !== 'ssr';
	});

	const sveltePlugin: Plugin = {
		name: 'rasputin-browser-svelte',
		enforce: 'post',
		configResolved(config) {
			artifactsDir = options.artifactsDir ?? resolve(config.root, '.rasputin');
			projectRoot = config.root;
		},
		transform: {
			order: 'post',
			handler(code, id, transformOptions) {
				if (transformOptions?.ssr) return undefined;
				if (!isCompiledSvelteModule(id, options.onlyIfPathIncludes)) return undefined;
				const filePath = id.split('?')[0];
				if (!filePath) return undefined;
				let incomingMap: unknown;
				try {
					incomingMap =
						typeof this.getCombinedSourcemap === 'function'
							? this.getCombinedSourcemap()
							: undefined;
				} catch {
					incomingMap = undefined;
				}
				return recordInstrumented(code, filePath, code, incomingMap);
			},
		},
	};

	Reflect.set(sveltePlugin, 'applyToEnvironment', (environmentRef: { name: string }) => {
		return environmentRef.name !== 'ssr';
	});

	return [plugin, sveltePlugin];
};
