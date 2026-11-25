/**
 * Upload fingerprints must match the Rasputin API
 * `fingerprintInstrumentationManifestUpload`. v is the fingerprint algorithm,
 * not the manifest schema. repositoryPath and verification are server-written.
 */
import { sha256Hex } from '../generic/sha256-hex';
import type { InstrumentationManifestContent } from '../instrumentation-manifest/instrumentation-manifest-types';
import { canonicalJson } from './canonical-json';

type HashedSource = InstrumentationManifestContent['sources'][number];

const hashCache = new WeakMap<object, string>();

const INSTRUMENTATION_MANIFEST_UPLOAD_FINGERPRINT_VERSION = 2;

export const instrumentationManifestUploadFingerprintFields = {
	schema_version: true,
	sourceRoots: true,
	sources: true,
} satisfies Record<keyof Omit<InstrumentationManifestContent, 'verification'>, true>;

const hashableSource = (source: HashedSource) => {
	const { repositoryPath: _repositoryPath, ...rest } = source;
	return rest;
};

const compareCanonical = (left: unknown, right: unknown): number => {
	return canonicalJson(left).localeCompare(canonicalJson(right));
};

const sourceSortKey = (source: HashedSource): string =>
	`${source.packageName ?? ''}\0${source.packageRelativePath}`;

export const fingerprintInstrumentationManifestUpload = (
	manifest: InstrumentationManifestContent,
): string => {
	const cached = hashCache.get(manifest);
	if (cached) return cached;

	const sources = manifest.sources.map(hashableSource).sort((left, right) => {
		const leftKey = sourceSortKey(left);
		const rightKey = sourceSortKey(right);
		if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
		return compareCanonical(left, right);
	});

	const hash = sha256Hex(
		canonicalJson({
			v: INSTRUMENTATION_MANIFEST_UPLOAD_FINGERPRINT_VERSION,
			schema_version: manifest.schema_version,
			sourceRoots: manifest.sourceRoots ?? null,
			sources,
		}),
	);

	hashCache.set(manifest, hash);

	return hash;
};
