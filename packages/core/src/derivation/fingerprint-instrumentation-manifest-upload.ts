/**
 * Upload fingerprints must match the Rasputin API
 * `fingerprintInstrumentationManifestUpload`. v is the fingerprint algorithm,
 * not the manifest schema. repositoryPath and verification are server-written.
 */
import { sha256Hex } from '../generic/sha256-hex';
import type { InstrumentationManifestContent } from '../instrumentation-manifest/instrumentation-manifest-types';
import { canonicalJson } from './canonical-json';

type HashedSource = InstrumentationManifestContent['functions'][number]['source'];

const hashCache = new WeakMap<object, string>();

const INSTRUMENTATION_MANIFEST_UPLOAD_FINGERPRINT_VERSION = 1;

export const instrumentationManifestUploadFingerprintFields = {
	schema_version: true,
	sourceRoots: true,
	functions: true,
	callSites: true,
} satisfies Record<keyof Omit<InstrumentationManifestContent, 'verification'>, true>;

const hashableSource = (source: HashedSource) => {
	const { repositoryPath: _repositoryPath, ...rest } = source;
	return rest;
};

const compareCanonical = (left: unknown, right: unknown): number => {
	return canonicalJson(left).localeCompare(canonicalJson(right));
};

export const fingerprintInstrumentationManifestUpload = (
	manifest: InstrumentationManifestContent,
): string => {
	const cached = hashCache.get(manifest);
	if (cached) return cached;

	const functions = manifest.functions
		.map((fn) => ({ ...fn, source: hashableSource(fn.source) }))
		.sort((left, right) => {
			if (left.functionId !== right.functionId) {
				return left.functionId < right.functionId ? -1 : 1;
			}
			return compareCanonical(left, right);
		});

	const callSites = [...manifest.callSites].sort((left, right) => {
		if (left.id !== right.id) return left.id < right.id ? -1 : 1;
		return compareCanonical(left, right);
	});

	const hash = sha256Hex(
		canonicalJson({
			v: INSTRUMENTATION_MANIFEST_UPLOAD_FINGERPRINT_VERSION,
			schema_version: manifest.schema_version,
			sourceRoots: manifest.sourceRoots ?? null,
			functions,
			callSites,
		}),
	);

	hashCache.set(manifest, hash);

	return hash;
};
