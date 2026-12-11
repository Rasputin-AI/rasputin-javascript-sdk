/**
 * A bundle is usually deployed without the `package.json` files it was built from. The bundler plugin
 * therefore records the package of each source in an extension field of the source map.
 */
import type { TraceMap } from '@jridgewell/trace-mapping';
import type { SourceLocator } from '../source-identity/source-identity';

/** Keyed by the entry in the map's `sources`. */
export type BundledSources = Record<string, SourceLocator>;

export const BUNDLED_SOURCES_FIELD = 'x_rasputin_sources';

/** Re-keys the recorded packages by resolved source, which is what a position lookup returns. */
export const readBundledSources = (
	traceMap: TraceMap,
	map: { [BUNDLED_SOURCES_FIELD]?: BundledSources },
): Map<string, SourceLocator> => {
	const recorded = map[BUNDLED_SOURCES_FIELD] ?? {};
	const bySource = new Map<string, SourceLocator>();

	for (const [index, resolvedSource] of traceMap.resolvedSources.entries()) {
		const locator = recorded[traceMap.sources[index] ?? ''];
		if (locator) bySource.set(resolvedSource, locator);
	}

	return bySource;
};

/** Bundlers rename duplicates, so `validate` becomes `validate$1` and `Orders` becomes `Orders$2`. */
export const withoutBundlerSuffix = (functionName: string | undefined): string | undefined =>
	functionName?.replace(/\$\d+(?=\.|$)/g, '');
