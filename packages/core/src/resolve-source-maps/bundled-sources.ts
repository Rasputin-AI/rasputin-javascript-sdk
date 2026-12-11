/**
 * A bundle is usually deployed without the `package.json` files it was built from. The bundler plugin
 * therefore records the package of each source in an extension field of the source map.
 */
import type { TraceMap } from '@jridgewell/trace-mapping';
import type { SourceLocator } from '../source-identity/source-identity';

/** Keyed by the entry in the map's `sources`. */
export type BundledSources = Record<string, SourceLocator>;
/** Class names as written, keyed by the name the bundler gave them. */
export type BundledClasses = Record<string, string>;

export const BUNDLED_SOURCES_FIELD = 'x_rasputin_sources';
export const BUNDLED_CLASSES_FIELD = 'x_rasputin_classes';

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

export const readBundledClasses = (map: {
	[BUNDLED_CLASSES_FIELD]?: BundledClasses;
}): Map<string, string> => new Map(Object.entries(map[BUNDLED_CLASSES_FIELD] ?? {}));

/** A method frame is named after its class, as `Orders.find`, even when the bundler renamed it. */
export const withOriginalClassName = (
	functionName: string | undefined,
	classes: Map<string, string>,
): string | undefined =>
	functionName?.replace(/^[^.\s]+(?=\.)/, (className) => classes.get(className) ?? className);

/** Bundlers rename duplicates, so `validate` becomes `validate$1` and `Orders` becomes `Orders$2`. */
export const withoutBundlerSuffix = (functionName: string | undefined): string | undefined =>
	functionName?.replace(/\$\d+(?=\.|$)/g, '');
