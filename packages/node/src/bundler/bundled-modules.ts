/**
 * What the build learns about each module. It is written into the source maps for the running app and
 * uploaded as the instrumentation manifest.
 */
import { dirname, relative, resolve } from 'node:path';
import {
	BUNDLED_SOURCES_FIELD,
	type BundledSources,
	INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
	type InstrumentationManifestContent,
	type SourceLocator,
	sourceLocatorFromFile,
	sourceLocatorKey,
} from '@rasputin-ai/core';
import type { InstrumentedFunction } from './instrument-module';
import type { BundleFile } from './plugin-types';

type BundledModule = {
	locator: SourceLocator;
	/** A set, because a build with several output formats transforms each module again. */
	functionIds: Set<string>;
};

type SourceMapFile = {
	sources: string[];
	sourcesContent?: Array<string | null>;
};

/** The one file a build output module was compiled from, or `undefined` when it is not one. */
const compiledFrom = (
	moduleFile: string,
	functions: InstrumentedFunction[],
): string | undefined => {
	const files = new Set(functions.map((fn) => resolve(fn.filePath)));
	files.delete(resolve(moduleFile));
	if (files.size !== 1) return undefined;

	return [...files][0];
};

export const createBundledModules = () => {
	const modules = new Map<string, BundledModule>();
	const originalFiles = new Map<string, string>();

	const moduleAt = (filePath: string): BundledModule | undefined => {
		const key = resolve(filePath);
		const existing = modules.get(key);
		if (existing) return existing;

		const locator = sourceLocatorFromFile(key);
		if (!locator) return undefined;

		const added = { locator, functionIds: new Set<string>() };
		modules.set(key, added);

		return added;
	};

	const add = (moduleFile: string, functions: InstrumentedFunction[]) => {
		moduleAt(moduleFile);

		for (const { filePath, functionId } of functions) {
			moduleAt(filePath)?.functionIds.add(functionId);
		}

		const original = compiledFrom(moduleFile, functions);
		if (original) originalFiles.set(resolve(moduleFile), original);
	};

	// The positions already point into the original file, but Rolldown still names the build output.
	const nameOriginalFiles = (map: SourceMapFile, mapDirectory: string) => {
		for (const [index, source] of map.sources.entries()) {
			const original = originalFiles.get(resolve(mapDirectory, source));
			if (!original) continue;

			map.sources[index] = relative(mapDirectory, original).replaceAll('\\', '/');
			if (map.sourcesContent) map.sourcesContent[index] = null;
		}
	};

	const annotateSourceMap = (payload: string, mapDirectory: string): string => {
		const map = JSON.parse(payload) as SourceMapFile;
		nameOriginalFiles(map, mapDirectory);

		const bundledSources: BundledSources = {};

		for (const source of map.sources) {
			const module = modules.get(resolve(mapDirectory, source));
			if (module) bundledSources[source] = module.locator;
		}

		return JSON.stringify({ ...map, [BUNDLED_SOURCES_FIELD]: bundledSources });
	};

	const annotateSourceMaps = (outputDirectory: string, bundle: Record<string, BundleFile>) => {
		for (const [fileName, file] of Object.entries(bundle)) {
			if (file.type !== 'asset' || !fileName.endsWith('.map')) continue;

			const mapDirectory = resolve(outputDirectory, dirname(fileName));
			file.source = annotateSourceMap(String(file.source), mapDirectory);
		}
	};

	const instrumented = () => [...modules.values()].filter((module) => module.functionIds.size > 0);

	const summary = () => {
		const files = instrumented();
		const functions = files.reduce((total, module) => total + module.functionIds.size, 0);

		return `[rasputin] instrumented ${functions} functions in ${files.length} files`;
	};

	const manifest = (): InstrumentationManifestContent => {
		const sources = new Map(
			instrumented().map((module) => [sourceLocatorKey(module.locator), module.locator]),
		);

		return {
			schema_version: INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
			sources: [...sources.values()],
		};
	};

	return { add, annotateSourceMap, annotateSourceMaps, summary, manifest };
};
