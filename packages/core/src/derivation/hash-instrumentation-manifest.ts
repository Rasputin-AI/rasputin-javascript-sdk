/**
 * Fingerprints a manifest so investigation can tell whether the release source still matches
 * what ran at capture time.
 */

import { sha256Hex } from '../generic/sha256-hex';
import type { InstrumentationManifestContent } from '../instrumentation-manifest/instrumentation-manifest-types';
import { canonicalJson } from './canonical-json';

const hashCache = new WeakMap<object, string>();

type HashedSource = InstrumentationManifestContent['sources'][number];

const hashableSource = (source: HashedSource) => {
	const { repositoryPath: _repositoryPath, ...rest } = source;
	return rest;
};

export const hashInstrumentationManifest = (manifest: InstrumentationManifestContent): string => {
	const cached = hashCache.get(manifest);
	if (cached) return cached;
	const hash = sha256Hex(
		canonicalJson({
			schema_version: manifest.schema_version,
			sources: manifest.sources.map(hashableSource),
		}),
	);
	hashCache.set(manifest, hash);
	return hash;
};
