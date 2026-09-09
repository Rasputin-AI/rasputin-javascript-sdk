/**
 * Fingerprints a manifest so investigation can tell whether the release source still matches
 * what ran at capture time.
 */
import type { InstrumentationManifestContent } from '../instrumentation-manifest/instrumentation-manifest-types';
import { canonicalJson } from './canonical-json';
import { sha256Hex } from './sha256';

const hashCache = new WeakMap<object, string>();

type HashedSource = InstrumentationManifestContent['functions'][number]['source'];

const hashableSource = (source: HashedSource) => {
	const { repositoryPath: _repositoryPath, ...rest } = source;
	return rest;
};

const hashableLocated = <T extends { source: HashedSource }>(items: T[]) =>
	items.map((item) => ({ ...item, source: hashableSource(item.source) }));

export const hashInstrumentationManifest = (manifest: InstrumentationManifestContent): string => {
	const cached = hashCache.get(manifest);
	if (cached) return cached;
	const hash = sha256Hex(
		canonicalJson({
			schema_version: manifest.schema_version,
			functions: hashableLocated(manifest.functions),
			callSites: hashableLocated(manifest.callSites),
			destructures: hashableLocated(manifest.destructures),
		}),
	);
	hashCache.set(manifest, hash);
	return hash;
};
