/**
 * Bun production adapter for automatic function capture. Bun only exposes runtime transformation
 * through a preload plugin, so this adapter is intentionally a separate startup entry point: normal
 * SDK imports stay cheap, and applications opt into source instrumentation once per process.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { BunPlugin, Loader } from 'bun';
import { registerFunctionMetricDeclarations } from '../function-metrics/function-metric-declaration-registry';
import { recordInstrumentationManifestDelta } from './instrumentation-manifest-registry';
import { isApplicationSource } from './source-classification';
import { transformSourceCached } from './transform-disk-cache';

export type RasputinBunInstrumentationOptions = {
	/** Optional explicit source boundary. By default, all loaded local source is considered. */
	rootDir?: string;
	/** Further restrict loaded local source using its absolute runtime path. */
	include?: RegExp;
	/** Exclude loaded source using its absolute runtime path. */
	exclude?: RegExp;
	/** Internal package roots that must never be transformed, including workspace-linked SDKs. */
	excludedRoots?: readonly string[];
	debug?: boolean;
};

type InstrumentationLoadResult = {
	contents: string;
	loader: Loader;
	transformed: boolean;
};

const loaderFor = (filePath: string): Loader => {
	if (/\.tsx$/i.test(filePath)) return 'tsx';
	if (/\.jsx$/i.test(filePath)) return 'jsx';
	if (/\.[cm]?ts$/i.test(filePath)) return 'ts';
	return 'js';
};

// Bun runtime plugins do not support delegating from a matched onLoad hook.
// Keep common dependency/build paths out of the hook altogether.
const loadedSourceFilter =
	/^(?!.*[\\/](?:node_modules|dist|build|out|coverage|generated|\.git|\.next|\.svelte-kit|\.output|\.vercel|\.rasputin|\.turbo|\.yarn|\.pnpm|\.bun)[\\/]).*\.[cm]?[jt]sx?$/i;

export const isLoadedApplicationSource = (
	filePath: string,
	options: RasputinBunInstrumentationOptions = {},
): boolean => isApplicationSource(filePath, { ...options, includeBuildOutput: false });

/** Bun's runtime plugin loader requires an object even when a file is intentionally unchanged. */
export const loadSourceForInstrumentation = async (
	filePath: string,
	options: RasputinBunInstrumentationOptions = {},
): Promise<InstrumentationLoadResult> => {
	const absolutePath = resolve(filePath);
	const source = await readFile(absolutePath, 'utf8');
	if (!isLoadedApplicationSource(absolutePath, options)) {
		return { contents: source, loader: loaderFor(absolutePath), transformed: false };
	}

	try {
		const transformed = transformSourceCached(source, {
			filePath: absolutePath,
			functionMetrics: true,
		});
		if (transformed) {
			if (transformed.declarations) {
				registerFunctionMetricDeclarations(transformed.declarations);
			}
			recordInstrumentationManifestDelta(absolutePath, transformed.delta);
		}
		return {
			contents: transformed?.code ?? source,
			loader: loaderFor(absolutePath),
			transformed: transformed !== undefined,
		};
	} catch (error) {
		if (options.debug ?? process.env.RASPUTIN_DEBUG === '1') {
			const detail = error instanceof Error ? error.message : 'unknown error';
			console.info(`[rasputin] skipped instrumentation for ${absolutePath}: ${detail}`);
		}
		return { contents: source, loader: loaderFor(absolutePath), transformed: false };
	}
};

export const createRasputinBunPlugin = (
	options: RasputinBunInstrumentationOptions = {},
): BunPlugin => {
	const debug = options.debug ?? process.env.RASPUTIN_DEBUG === '1';
	return {
		name: 'rasputin-automatic-execution-instrumentation',
		setup(build) {
			if (debug) {
				console.info(
					options.rootDir
						? `[rasputin] automatic instrumentation active (source root: ${resolve(options.rootDir)})`
						: '[rasputin] automatic instrumentation active (loaded local source)',
				);
			}
			build.onLoad({ filter: loadedSourceFilter }, async ({ path }) => {
				const absolutePath = resolve(path);
				const result = await loadSourceForInstrumentation(absolutePath, options);
				if (debug && result.transformed) {
					console.info(`[rasputin] instrumented ${absolutePath}`);
				}
				return { contents: result.contents, loader: result.loader };
			});
		},
	};
};
