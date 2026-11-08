/**
 * Node production adapter for automatic function capture. Synchronous module hooks are required so
 * transformed application code keeps ordinary import timing and evaluation semantics. This is why
 * the supported Node floor is 22.15.0, where `module.registerHooks()` became available.
 */
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { registerFunctionMetricDeclarations } from '../function-metrics/function-metric-declaration-registry';
import { recordInstrumentationManifestDelta } from './instrumentation-manifest-registry';
import { isApplicationSource } from './source-classification';
import { createSourceMapLocationMapper } from './source-map-locations';
import { transformSourceCached } from './transform-disk-cache';

export type RasputinNodeInstrumentationOptions = {
	/** Internal package roots that must never be transformed, including workspace-linked SDKs. */
	excludedRoots?: readonly string[];
};

type LoadContext = { format?: string | null };

type LoadResult = {
	format?: string | null;
	source?: string | ArrayBuffer | ArrayBufferView | null;
	[key: string]: unknown;
};

type NextLoad = (url: string, context: LoadContext) => LoadResult;

type RegisterHooks = (hooks: {
	load: (url: string, context: LoadContext, nextLoad: NextLoad) => LoadResult;
}) => { deregister?: () => void };

const supportedFormat = /^(?:module|commonjs)(?:-typescript)?$/;

const registerHooks = (nodeModule as unknown as { registerHooks?: RegisterHooks }).registerHooks;

const sourceText = (source: LoadResult['source']): string | undefined => {
	if (typeof source === 'string') return source;
	if (source instanceof ArrayBuffer) return Buffer.from(source).toString('utf8');
	if (ArrayBuffer.isView(source)) {
		return Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString('utf8');
	}
	return undefined;
};

export const registerRasputinNodeHooks = (
	options: RasputinNodeInstrumentationOptions = {},
): void => {
	if (!registerHooks) {
		console.warn(
			'[rasputin] Automatic instrumentation is disabled because it requires Node.js 22.15.0 or newer.',
		);
		return;
	}

	const debug = process.env.RASPUTIN_DEBUG === '1';

	registerHooks({
		load(url, context, nextLoad) {
			const result = nextLoad(url, context);
			const format = result.format ?? context.format;
			if (!url.startsWith('file:') || !format || !supportedFormat.test(format)) return result;

			let filePath: string;
			try {
				filePath = fileURLToPath(url);
			} catch {
				return result;
			}
			if (
				!isApplicationSource(filePath, {
					includeBuildOutput: true,
					excludedRoots: options.excludedRoots,
				})
			)
				return result;

			const source = sourceText(result.source);
			if (source === undefined) return result;
			try {
				const transformed = transformSourceCached(source, {
					filePath,
					mapLocation: createSourceMapLocationMapper(filePath, source),
					functionMetrics: true,
				});
				if (!transformed) return result;
				if (transformed.declarations) {
					registerFunctionMetricDeclarations(transformed.declarations);
				}
				recordInstrumentationManifestDelta(filePath, transformed.delta);
				if (debug) {
					console.info(
						transformed.delta.alreadyInstrumented
							? `[rasputin] already instrumented ${filePath}`
							: `[rasputin] instrumented ${filePath}`,
					);
				}
				return { ...result, source: transformed.code };
			} catch (error) {
				if (debug) {
					const detail = error instanceof Error ? error.message : 'unknown error';
					console.info(`[rasputin] skipped instrumentation for ${filePath}: ${detail}`);
				}
				return result;
			}
		},
	});
};
