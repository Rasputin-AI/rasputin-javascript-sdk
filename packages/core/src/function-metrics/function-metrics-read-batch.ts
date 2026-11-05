import { isRecord } from '../generic/is-record';
import {
	functionIdentityCanonicalJson,
	functionIdentityKey,
	parseFunctionIdentityDescriptor,
} from './function-identity';
import { parseFunctionMetricsBucketStart } from './function-metrics-bucket';
import { isCanonicalFunctionMetricsExecutionKey } from './function-metrics-execution-key';
import type { FunctionMetricsIssues } from './function-metrics-issues';
import {
	FUNCTION_METRICS_MAX_COVERED_BUCKETS,
	FUNCTION_METRICS_MAX_EXECUTION_TYPES,
	FUNCTION_METRICS_MAX_FUNCTIONS,
	FUNCTION_METRICS_MAX_RUNTIME_ID_LENGTH,
	FUNCTION_METRICS_MAX_SOURCE_POSITION,
} from './function-metrics-limits';
import { exactKeys, readCount } from './function-metrics-parse';
import {
	FUNCTION_METRICS_COVERAGE_COUNTERS,
	FUNCTION_METRICS_COVERAGE_FIELDS,
	FUNCTION_METRICS_DECLARATION_FIELDS,
	FUNCTION_METRICS_EXECUTION_TYPE_FIELDS,
	FUNCTION_METRICS_SOURCE_RANGE_FIELDS,
	type FunctionMetricsCoverage,
	type FunctionMetricsDeclaration,
	type FunctionMetricsExecutionType,
	type FunctionMetricsSourceRange,
} from './function-metrics-wire';

const SOURCE_REVISION_PATTERN = /^[0-9a-f]{7,40}$/;
const LOGICAL_KEY_PATTERN = /^[0-9a-f]{64}$/;
const RUNTIME_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const FINGERPRINT_PATTERN = /^fp1_[0-9a-f]{64}$/;

const readSourceRange = (
	value: unknown,
	path: string,
	issues: FunctionMetricsIssues,
): FunctionMetricsSourceRange | null | undefined => {
	if (value === null) return null;
	if (!isRecord(value)) {
		issues.add('invalid_source_range', path);
		return undefined;
	}
	if (!exactKeys(value, FUNCTION_METRICS_SOURCE_RANGE_FIELDS, path, issues)) return undefined;

	const positions: number[] = [];
	for (const field of FUNCTION_METRICS_SOURCE_RANGE_FIELDS) {
		const position = value[field];
		const inRange =
			typeof position === 'number' &&
			Number.isSafeInteger(position) &&
			position >= 1 &&
			position <= FUNCTION_METRICS_MAX_SOURCE_POSITION;

		if (!inRange) {
			issues.add('invalid_source_range', `${path}.${field}`);
			return undefined;
		}

		positions.push(position);
	}

	const startLine = positions[0];
	const startColumn = positions[1];
	const endLine = positions[2];
	const endColumn = positions[3];
	if (
		startLine === undefined ||
		startColumn === undefined ||
		endLine === undefined ||
		endColumn === undefined
	) {
		return undefined;
	}

	if (endLine < startLine || (endLine === startLine && endColumn < startColumn)) {
		issues.add('invalid_source_range', path);
		return undefined;
	}

	return {
		start_line: startLine,
		start_column: startColumn,
		end_line: endLine,
		end_column: endColumn,
	};
};

export const readFunctionMetricsRelease = (
	value: unknown,
	issues: FunctionMetricsIssues,
): string | undefined => {
	if (typeof value !== 'string' || !SOURCE_REVISION_PATTERN.test(value)) {
		issues.add('invalid_source_revision', '$.release');
		return undefined;
	}

	return value;
};

const readDeclaration = (
	value: unknown,
	path: string,
	issues: FunctionMetricsIssues,
): FunctionMetricsDeclaration | undefined => {
	if (!isRecord(value)) {
		issues.add('invalid_type', path);
		return undefined;
	}
	if (!exactKeys(value, FUNCTION_METRICS_DECLARATION_FIELDS, path, issues)) return undefined;

	if (
		typeof value.runtime_id !== 'string' ||
		value.runtime_id.length > FUNCTION_METRICS_MAX_RUNTIME_ID_LENGTH ||
		!RUNTIME_ID_PATTERN.test(value.runtime_id)
	) {
		issues.add('invalid_runtime_id', `${path}.runtime_id`);
		return undefined;
	}
	if (typeof value.logical_key !== 'string' || !LOGICAL_KEY_PATTERN.test(value.logical_key)) {
		issues.add('invalid_logical_key', `${path}.logical_key`);
		return undefined;
	}
	if (value.identity_kind !== 'stable' && value.identity_kind !== 'release_scoped') {
		issues.add('invalid_identity_kind', `${path}.identity_kind`);
		return undefined;
	}

	const descriptor = parseFunctionIdentityDescriptor(
		value.descriptor,
		issues,
		`${path}.descriptor`,
	);
	const sourceRange = readSourceRange(value.source_range, `${path}.source_range`, issues);
	const fingerprint = value.implementation_fingerprint;

	if (
		fingerprint !== null &&
		(typeof fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(fingerprint))
	) {
		issues.add('invalid_fingerprint', `${path}.implementation_fingerprint`);
		return undefined;
	}
	if (!descriptor || sourceRange === undefined) return undefined;

	return {
		runtime_id: value.runtime_id,
		logical_key: value.logical_key,
		identity_kind: value.identity_kind,
		descriptor,
		source_range: sourceRange,
		implementation_fingerprint: fingerprint,
	};
};

export const readFunctionMetricsDeclarations = (
	value: unknown,
	issues: FunctionMetricsIssues,
): FunctionMetricsDeclaration[] | undefined => {
	if (!Array.isArray(value)) {
		issues.add('invalid_type', '$.functions');
		return undefined;
	}
	if (value.length > FUNCTION_METRICS_MAX_FUNCTIONS) {
		issues.add('too_many_functions', '$.functions');
		return undefined;
	}

	const declarations: FunctionMetricsDeclaration[] = [];
	let ok = true;

	for (let index = 0; index < value.length; index++) {
		const declaration = readDeclaration(value[index], `$.functions[${index}]`, issues);
		if (!declaration) ok = false;
		else declarations.push(declaration);
	}

	return ok ? declarations : undefined;
};

export const readFunctionMetricsExecutionTypes = (
	value: unknown,
	issues: FunctionMetricsIssues,
): FunctionMetricsExecutionType[] | undefined => {
	if (!Array.isArray(value)) {
		issues.add('invalid_type', '$.execution_types');
		return undefined;
	}

	if (value.length > FUNCTION_METRICS_MAX_EXECUTION_TYPES) {
		issues.add('too_many_execution_types', '$.execution_types');
		return undefined;
	}

	const types: FunctionMetricsExecutionType[] = [];
	const seen = new Set<string>();
	let ok = true;

	for (let index = 0; index < value.length; index++) {
		const entry = value[index];
		const path = `$.execution_types[${index}]`;

		if (!isRecord(entry)) {
			issues.add('invalid_type', path);
			ok = false;
			continue;
		}
		if (!exactKeys(entry, FUNCTION_METRICS_EXECUTION_TYPE_FIELDS, path, issues)) {
			ok = false;
			continue;
		}
		if (
			typeof entry.execution_key !== 'string' ||
			!isCanonicalFunctionMetricsExecutionKey(entry.execution_key)
		) {
			issues.add('invalid_execution_key', `${path}.execution_key`);
			ok = false;
			continue;
		}
		if (seen.has(entry.execution_key)) {
			issues.add('duplicate_execution_type', `${path}.execution_key`);
			ok = false;
			continue;
		}

		seen.add(entry.execution_key);
		types.push({ execution_key: entry.execution_key });
	}

	return ok ? types : undefined;
};

export const readFunctionMetricsCoverage = (
	value: unknown,
	issues: FunctionMetricsIssues,
): FunctionMetricsCoverage | undefined => {
	if (!isRecord(value)) {
		issues.add('invalid_type', '$.coverage');
		return undefined;
	}
	if (!exactKeys(value, FUNCTION_METRICS_COVERAGE_FIELDS, '$.coverage', issues)) return undefined;
	if (!Array.isArray(value.covered_bucket_starts)) {
		issues.add('coverage_invalid', '$.coverage.covered_bucket_starts');
		return undefined;
	}
	if (value.covered_bucket_starts.length > FUNCTION_METRICS_MAX_COVERED_BUCKETS) {
		issues.add('too_many_buckets', '$.coverage.covered_bucket_starts');
		return undefined;
	}

	const covered: string[] = [];
	let previous = '';

	for (let index = 0; index < value.covered_bucket_starts.length; index++) {
		const entry = value.covered_bucket_starts[index];
		if (typeof entry !== 'string' || parseFunctionMetricsBucketStart(entry) === undefined) {
			issues.add('invalid_bucket_start', `$.coverage.covered_bucket_starts[${index}]`);
			return undefined;
		}
		if (previous && entry <= previous) {
			issues.add('coverage_invalid', `$.coverage.covered_bucket_starts[${index}]`);
			return undefined;
		}

		previous = entry;
		covered.push(entry);
	}

	const counters = {
		skipped_unresolved_execution_type: 0,
		dropped_active_series: 0,
		dropped_byte_budget: 0,
		dropped_queue_budget: 0,
		dropped_late_completion: 0,
		dropped_unexportable: 0,
	};

	for (const field of FUNCTION_METRICS_COVERAGE_COUNTERS) {
		const count = readCount(value[field], `$.coverage.${field}`, issues);
		if (count === undefined) return undefined;
		counters[field] = count;
	}

	return { covered_bucket_starts: covered, ...counters };
};

export const checkFunctionMetricsIdentities = (
	declarations: readonly FunctionMetricsDeclaration[],
	issues: FunctionMetricsIssues,
): void => {
	const runtimeIds = new Set<string>();
	const canonicalByKey = new Map<string, string>();

	for (let index = 0; index < declarations.length; index++) {
		const declaration = declarations[index];
		if (!declaration) continue;

		const path = `$.functions[${index}]`;
		if (runtimeIds.has(declaration.runtime_id)) {
			issues.add('duplicate_runtime_id', `${path}.runtime_id`);
		}
		runtimeIds.add(declaration.runtime_id);

		const canonical = functionIdentityCanonicalJson(declaration.descriptor);
		if (declaration.logical_key !== functionIdentityKey(declaration.descriptor)) {
			issues.add('identity_key_mismatch', `${path}.logical_key`);
		}
		if (declaration.identity_kind !== declaration.descriptor.identity_kind) {
			issues.add('identity_kind_mismatch', `${path}.identity_kind`);
		}

		const previous = canonicalByKey.get(declaration.logical_key);
		if (previous === undefined) {
			canonicalByKey.set(declaration.logical_key, canonical);
		} else if (previous !== canonical) {
			issues.add('identity_conflict', `${path}.logical_key`);
		} else if (declaration.identity_kind === 'stable') {
			issues.add('duplicate_stable_identity', `${path}.logical_key`);
		}

		if (declaration.descriptor.identity_kind !== 'release_scoped') continue;

		if (declaration.descriptor.declaration_id !== declaration.runtime_id) {
			issues.add('declaration_id_mismatch', `${path}.descriptor.declaration_id`);
		}
	}
};
