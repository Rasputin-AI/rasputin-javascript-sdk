import { isRasputinEnvironment } from '../environment';
import { isRecord } from '../generic/is-record';
import { sha256Hex } from '../generic/sha256-hex';
import {
	isFunctionMetricsBucketInWindow,
	parseFunctionMetricsBucketStart,
} from './function-metrics-bucket';
import { coalesceFunctionMetricMinutes } from './function-metrics-coalesce';
import { createFunctionMetricsIssues, type FunctionMetricsIssue } from './function-metrics-issues';
import {
	FUNCTION_METRICS_MAX_DECODED_BYTES,
	FUNCTION_METRICS_MAX_MINUTE_ROWS,
	FUNCTION_METRICS_SCHEMA_VERSION,
	type FunctionMetricsMeasurementFormat,
	isFunctionMetricsMeasurementFormat,
} from './function-metrics-limits';
import { readFunctionMetricsMinute } from './function-metrics-minute';
import { exactKeys } from './function-metrics-parse';
import {
	checkFunctionMetricsIdentities,
	readFunctionMetricsCoverage,
	readFunctionMetricsDeclarations,
	readFunctionMetricsExecutionTypes,
	readFunctionMetricsRelease,
} from './function-metrics-read-batch';
import {
	FUNCTION_METRICS_BATCH_FIELDS,
	type FunctionMetricsBatch,
	type FunctionMetricsMinute,
} from './function-metrics-wire';

export type ValidateFunctionMetricsBatchOptions = {
	observedAt: Date;
	decodedByteLength: number;
};

export type FunctionMetricsBatchValidation =
	| { ok: true; batch: FunctionMetricsBatch }
	| { ok: false; issues: FunctionMetricsIssue[] };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const decodedSizeIsAllowed = (decodedByteLength: number): boolean =>
	Number.isSafeInteger(decodedByteLength) &&
	decodedByteLength >= 0 &&
	decodedByteLength <= FUNCTION_METRICS_MAX_DECODED_BYTES;

const readMinutes = (
	value: readonly unknown[],
	format: FunctionMetricsMeasurementFormat | undefined,
	issues: ReturnType<typeof createFunctionMetricsIssues>,
): FunctionMetricsMinute[] | undefined => {
	const minutes: FunctionMetricsMinute[] = [];
	let ok = true;

	for (let index = 0; index < value.length; index++) {
		const minute = readFunctionMetricsMinute(value[index], `$.minutes[${index}]`, format, issues);
		if (!minute) ok = false;
		else minutes.push(minute);
	}

	return ok ? minutes : undefined;
};

const checkMinuteReferences = (
	minutes: readonly FunctionMetricsMinute[],
	functionCount: number | undefined,
	executionTypeCount: number | undefined,
	covered: ReadonlySet<string> | undefined,
	observedAtMs: number,
	issues: ReturnType<typeof createFunctionMetricsIssues>,
): void => {
	for (const minute of minutes) {
		if (functionCount !== undefined && minute.function_index >= functionCount) {
			issues.add('invalid_dictionary_index', '$.minutes');
		}
		if (executionTypeCount !== undefined && minute.execution_type_index >= executionTypeCount) {
			issues.add('invalid_dictionary_index', '$.minutes');
		}
		if (covered && !covered.has(minute.bucket_start)) {
			issues.add('coverage_bucket_missing', '$.minutes');
		}

		const start = parseFunctionMetricsBucketStart(minute.bucket_start);
		if (start !== undefined && !isFunctionMetricsBucketInWindow(start, observedAtMs)) {
			issues.add('bucket_outside_window', '$.minutes');
		}
	}

	const coalesced = coalesceFunctionMetricMinutes(minutes);
	if (!coalesced.ok) issues.add('integer_overflow', '$.minutes');
};

/** SHA-256 of the exact decoded JSON bytes. Retries must resend those bytes. */
export const functionMetricsBatchDigest = (decodedPayload: Uint8Array): string =>
	sha256Hex(decodedPayload);

export const encodeFunctionMetricsBatch = (batch: FunctionMetricsBatch): Uint8Array =>
	new TextEncoder().encode(JSON.stringify(batch));

export const validateFunctionMetricsBatch = (
	value: unknown,
	options: ValidateFunctionMetricsBatchOptions,
): FunctionMetricsBatchValidation => {
	const issues = createFunctionMetricsIssues();
	const observedAtMs = options.observedAt.getTime();

	if (Number.isNaN(observedAtMs)) {
		issues.add('invalid_observed_at', '$');
		return { ok: false, issues: issues.items };
	}
	if (!decodedSizeIsAllowed(options.decodedByteLength)) {
		issues.add('decoded_payload_too_large', '$');
	}
	if (!isRecord(value)) {
		issues.add('invalid_type', '$');
		return { ok: false, issues: issues.items };
	}
	if (!exactKeys(value, FUNCTION_METRICS_BATCH_FIELDS, '$', issues)) {
		return { ok: false, issues: issues.items };
	}

	if (value.schema_version !== FUNCTION_METRICS_SCHEMA_VERSION) {
		issues.add('invalid_schema_version', '$.schema_version');
	}

	const format = isFunctionMetricsMeasurementFormat(value.measurement_format)
		? value.measurement_format
		: undefined;

	if (!format) issues.add('invalid_measurement_format', '$.measurement_format');

	if (typeof value.producer_id !== 'string' || !UUID_PATTERN.test(value.producer_id)) {
		issues.add('invalid_uuid', '$.producer_id');
	}
	if (typeof value.batch_id !== 'string' || !UUID_PATTERN.test(value.batch_id)) {
		issues.add('invalid_uuid', '$.batch_id');
	}
	if (!isRasputinEnvironment(value.environment)) {
		issues.add('invalid_environment', '$.environment');
	}

	const release = readFunctionMetricsRelease(value.release, issues);
	const functions = readFunctionMetricsDeclarations(value.functions, issues);
	const executionTypes = readFunctionMetricsExecutionTypes(value.execution_types, issues);
	const coverage = readFunctionMetricsCoverage(value.coverage, issues);

	if (!Array.isArray(value.minutes)) {
		issues.add('invalid_type', '$.minutes');
		return { ok: false, issues: issues.items };
	}
	if (value.minutes.length > FUNCTION_METRICS_MAX_MINUTE_ROWS) {
		issues.add('too_many_rows', '$.minutes');
		return { ok: false, issues: issues.items };
	}

	const minutes = readMinutes(value.minutes, format, issues);

	if (functions) checkFunctionMetricsIdentities(functions, issues);

	if (coverage) {
		for (const bucket of coverage.covered_bucket_starts) {
			const start = parseFunctionMetricsBucketStart(bucket);
			if (start !== undefined && !isFunctionMetricsBucketInWindow(start, observedAtMs)) {
				issues.add('bucket_outside_window', '$.coverage.covered_bucket_starts');
			}
		}
	}

	if (minutes) {
		checkMinuteReferences(
			minutes,
			functions?.length,
			executionTypes?.length,
			coverage ? new Set(coverage.covered_bucket_starts) : undefined,
			observedAtMs,
			issues,
		);
	}

	if (
		issues.items.length > 0 ||
		value.schema_version !== FUNCTION_METRICS_SCHEMA_VERSION ||
		!format ||
		typeof value.producer_id !== 'string' ||
		typeof value.batch_id !== 'string' ||
		!isRasputinEnvironment(value.environment) ||
		!release ||
		!functions ||
		!executionTypes ||
		!coverage ||
		!minutes
	) {
		return { ok: false, issues: issues.items };
	}

	return {
		ok: true,
		batch: {
			schema_version: FUNCTION_METRICS_SCHEMA_VERSION,
			measurement_format: format,
			producer_id: value.producer_id,
			batch_id: value.batch_id,
			environment: value.environment,
			release,
			functions,
			execution_types: executionTypes,
			minutes,
			coverage,
		},
	};
};
