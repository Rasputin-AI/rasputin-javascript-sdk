import { isRecord } from '../generic/is-record';
import type { SourceVerification } from './instrumentation-manifest-types';

const isVerificationStatus = (value: unknown): value is SourceVerification['status'] =>
	value === 'verified' ||
	value === 'partial' ||
	value === 'ambiguous' ||
	value === 'unavailable' ||
	value === 'commit_not_found';

const isIssueReason = (
	value: unknown,
): value is SourceVerification['unresolved'][number]['reason'] =>
	value === 'not_found' ||
	value === 'ambiguous' ||
	value === 'invalid_mapping' ||
	value === 'github_unavailable' ||
	value === 'commit_not_found';

const readUnresolved = (value: unknown): SourceVerification['unresolved'] | null => {
	if (!Array.isArray(value)) return null;
	const unresolved: SourceVerification['unresolved'] = [];

	for (const item of value) {
		if (
			!isRecord(item) ||
			typeof item.packageRelativePath !== 'string' ||
			!isIssueReason(item.reason)
		) {
			return null;
		}

		unresolved.push({
			packageRelativePath: item.packageRelativePath,
			reason: item.reason,
			...(typeof item.packageName === 'string' ? { packageName: item.packageName } : {}),
			...(Array.isArray(item.candidates) &&
			item.candidates.every((candidate) => typeof candidate === 'string')
				? { candidates: item.candidates }
				: {}),
		});
	}

	return unresolved;
};

const readPackages = (value: unknown): SourceVerification['packages'] => {
	if (!Array.isArray(value)) return undefined;
	const packages: NonNullable<SourceVerification['packages']> = [];

	for (const item of value) {
		if (!isRecord(item) || typeof item.repositoryRoot !== 'string') continue;

		packages.push({
			repositoryRoot: item.repositoryRoot,
			...(typeof item.packageName === 'string' ? { packageName: item.packageName } : {}),
		});
	}

	return packages;
};

export const unavailableSourceVerification = (): SourceVerification => ({
	status: 'unavailable',
	verified: 0,
	unresolved: [],
});

export const readSourceVerification = (value: unknown): SourceVerification | null => {
	if (
		!isRecord(value) ||
		!isVerificationStatus(value.status) ||
		typeof value.verified !== 'number'
	) {
		return null;
	}

	const unresolved = readUnresolved(value.unresolved);
	if (!unresolved) return null;

	const packages = readPackages(value.packages);

	return {
		status: value.status,
		verified: value.verified,
		unresolved,
		...(packages ? { packages } : {}),
	};
};

export const payloadOf = (value: unknown): Record<string, unknown> | null => {
	if (!isRecord(value) || !isRecord(value.payload)) return null;
	return value.payload;
};
