/**
 * Transformed modules and RasputinInit can load through different bundled package instances. This
 * global registry collects static source facts without assuming the deployed filesystem mirrors Git.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
	INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
	type InstrumentationManifestContent,
	type InstrumentationManifestSourceFile,
	type InstrumentationParamBinding,
	sourceLocatorFromFile,
	sourceLocatorKey,
} from '@rasputin-ai/core';
import type { InstrumentationManifestDelta } from '@rasputin-ai/instrumentation';
import { definitionFromEncodedPlan } from '@rasputin-ai/recorder';

const INSTRUMENTATION_MANIFEST_SYMBOL = 'rasputin.instrumentation.manifest.v4';

const registrySymbol = Symbol.for(INSTRUMENTATION_MANIFEST_SYMBOL);

type SnapshotCache = {
	generation: number;
	optionsKey: string;
	manifest: InstrumentationManifestContent | undefined;
};

type InstrumentationManifestRegistry = {
	__rasputinManifestRegistry: true;
	files: Map<string, InstrumentationManifestDelta>;
	prebuilt?: InstrumentationManifestContent;
	generation: number;
	uploadedGeneration: number;
	alreadyInstrumented: number;
	onDirty?: () => void;
	snapshotCache?: SnapshotCache;
	paramsCache?: {
		generation: number;
		params: Map<string, InstrumentationParamBinding[]>;
	};
};

type SnapshotOptions = {
	sourceRoot?: string;
	sourceRoots?: Record<string, string>;
};

const getRegistry = (): InstrumentationManifestRegistry => {
	const existing = Reflect.get(globalThis, registrySymbol) as
		| Partial<InstrumentationManifestRegistry>
		| undefined;
	if (
		existing?.__rasputinManifestRegistry &&
		existing.files instanceof Map &&
		typeof existing.generation === 'number' &&
		typeof existing.uploadedGeneration === 'number'
	) {
		const registry = existing as InstrumentationManifestRegistry;
		if (typeof registry.alreadyInstrumented !== 'number') registry.alreadyInstrumented = 0;
		return registry;
	}

	const registry: InstrumentationManifestRegistry = {
		__rasputinManifestRegistry: true,
		files: new Map(),
		generation: 0,
		uploadedGeneration: 0,
		alreadyInstrumented: 0,
	};
	Reflect.set(globalThis, registrySymbol, registry);
	return registry;
};

const rememberSource = (
	sources: Map<string, InstrumentationManifestSourceFile>,
	source: InstrumentationManifestSourceFile,
) => {
	const key = sourceLocatorKey(source);
	const previous = sources.get(key);

	sources.set(key, {
		...previous,
		packageRelativePath: source.packageRelativePath,
		...(source.packageName
			? { packageName: source.packageName }
			: previous?.packageName
				? { packageName: previous.packageName }
				: {}),
		...(source.repositoryPath
			? { repositoryPath: source.repositoryPath }
			: previous?.repositoryPath
				? { repositoryPath: previous.repositoryPath }
				: {}),
	});
};

export const recordInstrumentationManifestDelta = (
	filePath: string,
	delta: InstrumentationManifestDelta,
): void => {
	const registry = getRegistry();
	if (delta.alreadyInstrumented) {
		registry.alreadyInstrumented += 1;
		return;
	}
	registry.files.set(resolve(filePath), delta);
	registry.generation += 1;
	registry.onDirty?.();
};

export const recordPrebuiltInstrumentationManifest = (
	manifest: InstrumentationManifestContent,
): void => {
	const registry = getRegistry();
	registry.prebuilt = manifest;
	registry.generation += 1;
	registry.onDirty?.();
};

const loadInstrumentationManifestFile = (path: string): boolean => {
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8')) as InstrumentationManifestContent;
		if (parsed.schema_version !== INSTRUMENTATION_MANIFEST_SCHEMA_VERSION) return false;
		if (!Array.isArray(parsed.sources)) return false;
		recordPrebuiltInstrumentationManifest(parsed);
		return true;
	} catch {
		return false;
	}
};

export const loadInstrumentationManifestIfPresent = (path: string | undefined): void => {
	if (!path || !existsSync(path)) return;
	loadInstrumentationManifestFile(path);
};

export const isInstrumentationManifestDirty = (): boolean => {
	const registry = getRegistry();
	return (
		registry.generation !== registry.uploadedGeneration &&
		(registry.files.size > 0 || registry.prebuilt !== undefined)
	);
};

export const instrumentationManifestGeneration = (): number => getRegistry().generation;

export const instrumentationCoverageStats = (): {
	instrumented: number;
	instrumentedAsync: number;
	alreadyInstrumented: number;
	skippedByReason: Record<string, number>;
} => {
	const registry = getRegistry();
	let instrumented = 0;
	let instrumentedAsync = 0;
	const skippedByReason: Record<string, number> = {};
	for (const delta of registry.files.values()) {
		for (const fn of delta.functions) {
			if (fn.instrumented === false) {
				if (!fn.skipReason) continue;
				skippedByReason[fn.skipReason] = (skippedByReason[fn.skipReason] ?? 0) + 1;
			} else {
				instrumented += 1;
				if (fn.asyncFunction) instrumentedAsync += 1;
			}
		}
	}
	if (registry.alreadyInstrumented > 0) {
		skippedByReason.already_instrumented = registry.alreadyInstrumented;
	}
	return {
		instrumented,
		instrumentedAsync,
		alreadyInstrumented: registry.alreadyInstrumented,
		skippedByReason,
	};
};

export const instrumentationManifestModuleCount = (): number => {
	const registry = getRegistry();
	if (registry.files.size > 0) return registry.files.size;
	if (!registry.prebuilt) return 0;
	return registry.prebuilt.sources.length;
};

const snapshotOptionsKey = (options: SnapshotOptions) =>
	JSON.stringify({
		sourceRoot: options.sourceRoot ?? '',
		sourceRoots: options.sourceRoots ?? {},
	});

export const snapshotInstrumentationManifest = (
	options: SnapshotOptions = {},
): InstrumentationManifestContent | undefined => {
	const registry = getRegistry();
	const optionsKey = snapshotOptionsKey(options);
	if (
		registry.snapshotCache &&
		registry.snapshotCache.generation === registry.generation &&
		registry.snapshotCache.optionsKey === optionsKey
	) {
		return registry.snapshotCache.manifest;
	}

	const sources = new Map<string, InstrumentationManifestSourceFile>();
	for (const source of registry.prebuilt?.sources ?? []) rememberSource(sources, source);

	const remember = (manifest: InstrumentationManifestContent | undefined) => {
		registry.snapshotCache = {
			generation: registry.generation,
			optionsKey,
			manifest,
		};
		return manifest;
	};

	for (const [filePath, delta] of registry.files) {
		let recorded = false;
		for (const fn of delta.functions) {
			const definition = definitionFromEncodedPlan(fn.plan);
			if (!definition.source) continue;
			rememberSource(sources, {
				packageRelativePath: definition.source.packageRelativePath,
				...(definition.source.packageName ? { packageName: definition.source.packageName } : {}),
				...(definition.source.repositoryPath
					? { repositoryPath: definition.source.repositoryPath }
					: {}),
			});
			recorded = true;
		}
		if (recorded) continue;
		const locator = sourceLocatorFromFile(filePath);
		if (locator) rememberSource(sources, locator);
	}

	if (registry.prebuilt && registry.files.size === 0) {
		if (!options.sourceRoot && !options.sourceRoots) return remember(registry.prebuilt);
		return remember({
			...registry.prebuilt,
			sourceRoots: {
				...(options.sourceRoot ? { default: options.sourceRoot } : {}),
				packages: { ...(options.sourceRoots ?? {}) },
			},
		});
	}

	if (sources.size === 0) return remember(undefined);

	const packages = { ...registry.prebuilt?.sourceRoots?.packages, ...options.sourceRoots };
	const sourceRoot = options.sourceRoot ?? registry.prebuilt?.sourceRoots?.default;

	return remember({
		schema_version: INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
		...(sourceRoot || Object.keys(packages).length > 0
			? {
					sourceRoots: {
						...(sourceRoot ? { default: sourceRoot } : {}),
						packages,
					},
				}
			: {}),
		sources: [...sources.values()],
	});
};

const collectParamsByFunctionId = (): Map<string, InstrumentationParamBinding[]> => {
	const registry = getRegistry();
	if (registry.paramsCache?.generation === registry.generation) return registry.paramsCache.params;

	const params = new Map<string, InstrumentationParamBinding[]>();
	for (const delta of registry.files.values()) {
		for (const fn of delta.functions) {
			if (!fn.params || fn.params.length === 0) continue;
			const definition = definitionFromEncodedPlan(fn.plan);
			params.set(definition.functionId, fn.params);
		}
	}
	registry.paramsCache = { generation: registry.generation, params };
	return params;
};

export const paramsForRuntimeFunction = (
	functionId: string,
): InstrumentationParamBinding[] | undefined => {
	const params = collectParamsByFunctionId().get(functionId);
	return params && params.length > 0 ? params : undefined;
};

export const markInstrumentationManifestUploaded = (generation: number): void => {
	const registry = getRegistry();
	if (registry.generation === generation) registry.uploadedGeneration = generation;
};

export const setInstrumentationManifestOnDirty = (onDirty?: () => void): void => {
	getRegistry().onDirty = onDirty;
};

export const resetInstrumentationManifestRegistry = (): void => {
	Reflect.deleteProperty(globalThis, registrySymbol);
};
