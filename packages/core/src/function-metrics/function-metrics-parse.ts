import type { FunctionMetricsIssues } from './function-metrics-issues';

export const isMember = <T extends string>(values: readonly T[], value: unknown): value is T =>
	typeof value === 'string' && values.some((candidate) => candidate === value);

export const exactKeys = (
	value: Record<string, unknown>,
	keys: readonly string[],
	path: string,
	issues: FunctionMetricsIssues,
): boolean => {
	let ok = true;
	const present = new Set(Object.keys(value));

	for (const key of keys) {
		if (!present.has(key)) {
			issues.add('missing_field', `${path}.${key}`);
			ok = false;
		}
	}

	for (const key of present) {
		if (!keys.includes(key)) {
			issues.add('unknown_field', `${path}.${key}`);
			ok = false;
		}
	}

	return ok;
};

export const readCount = (
	value: unknown,
	path: string,
	issues: FunctionMetricsIssues,
): number | undefined => {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		issues.add('invalid_count', path);
		return undefined;
	}

	return value;
};

export const readDuration = (
	value: unknown,
	path: string,
	issues: FunctionMetricsIssues,
): number | undefined => {
	if (
		typeof value !== 'number' ||
		!Number.isFinite(value) ||
		value < 0 ||
		value > Number.MAX_SAFE_INTEGER
	) {
		issues.add('invalid_duration', path);
		return undefined;
	}

	return value;
};

export const addCount = (left: number, right: number): number | undefined => {
	const sum = left + right;
	return Number.isSafeInteger(sum) ? sum : undefined;
};

export const addDuration = (left: number, right: number): number | undefined => {
	const sum = left + right;
	if (!Number.isFinite(sum) || sum < 0 || sum > Number.MAX_SAFE_INTEGER) return undefined;
	return sum;
};
