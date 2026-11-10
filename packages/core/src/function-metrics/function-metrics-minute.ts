import { isRecord } from '../generic/is-record';
import { parseFunctionMetricsBucketStart } from './function-metrics-bucket';
import type { FunctionMetricsIssues } from './function-metrics-issues';
import {
	FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT,
	FUNCTION_METRICS_MEASUREMENT_FORMAT,
	FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT,
	type FunctionMetricsMeasurementFormat,
} from './function-metrics-limits';
import { addCount, exactKeys, readCount, readDuration } from './function-metrics-parse';
import {
	FUNCTION_METRICS_MINUTE_FIELDS,
	type FunctionMetricsMinute,
} from './function-metrics-wire';

const readHistogram = (
	value: unknown,
	path: string,
	issues: FunctionMetricsIssues,
): Array<[number, number]> | undefined => {
	if (!Array.isArray(value) || value.length > FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT) {
		issues.add('histogram_invalid', path);
		return undefined;
	}

	const cells: Array<[number, number]> = [];
	let previous = -1;

	for (let index = 0; index < value.length; index++) {
		const cell = value[index];
		const cellPath = `${path}[${index}]`;

		if (!Array.isArray(cell) || cell.length !== 2) {
			issues.add('histogram_invalid', cellPath);
			return undefined;
		}

		const bucket = cell[0];
		const count = cell[1];
		const bucketIsValid =
			typeof bucket === 'number' &&
			Number.isSafeInteger(bucket) &&
			bucket > previous &&
			bucket < FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT;
		const countIsValid = typeof count === 'number' && Number.isSafeInteger(count) && count >= 1;

		if (!bucketIsValid || !countIsValid) {
			issues.add('histogram_invalid', cellPath);
			return undefined;
		}

		previous = bucket;
		cells.push([bucket, count]);
	}

	return cells;
};

const histogramTotal = (cells: readonly (readonly [number, number])[]): number | undefined => {
	let total = 0;

	for (const cell of cells) {
		const count = cell[1];
		const sum = addCount(total, count);
		if (sum === undefined) return undefined;
		total = sum;
	}

	return total;
};

const readNullableDuration = (
	value: unknown,
	path: string,
	issues: FunctionMetricsIssues,
): number | null | undefined => {
	if (value === null) return null;
	return readDuration(value, path, issues);
};

const checkTiming = (
	path: string,
	format: FunctionMetricsMeasurementFormat | undefined,
	completed: number,
	sampleCount: number,
	sampleSum: number,
	sampleMin: number | null,
	sampleMax: number | null,
	histogram: readonly (readonly [number, number])[],
	invalidTiming: number,
	issues: FunctionMetricsIssues,
): void => {
	const countedSamples = addCount(sampleCount, invalidTiming);

	if (countedSamples === undefined) {
		issues.add('integer_overflow', `${path}.duration_sample_count`);
	} else if (format === FUNCTION_METRICS_MEASUREMENT_FORMAT && countedSamples !== completed) {
		issues.add('full_timing_sample_mismatch', path);
	} else if (format === FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT && countedSamples > completed) {
		issues.add('invalid_count', `${path}.duration_sample_count`);
	}

	const total = histogramTotal(histogram);
	if (total === undefined) {
		issues.add('integer_overflow', `${path}.duration_histogram`);
	} else if (total !== sampleCount) {
		issues.add('histogram_count_mismatch', `${path}.duration_histogram`);
	}

	if (sampleCount === 0) {
		if (sampleMin !== null || sampleMax !== null || sampleSum !== 0) {
			issues.add('min_max_invalid', path);
		}
		return;
	}

	const boundsAreValid =
		sampleMin !== null &&
		sampleMax !== null &&
		sampleMin <= sampleMax &&
		sampleSum >= sampleMin &&
		sampleSum / sampleCount <= sampleMax;

	if (!boundsAreValid) issues.add('min_max_invalid', path);
};

export const readFunctionMetricsMinute = (
	value: unknown,
	path: string,
	format: FunctionMetricsMeasurementFormat | undefined,
	issues: FunctionMetricsIssues,
): FunctionMetricsMinute | undefined => {
	if (!isRecord(value)) {
		issues.add('invalid_type', path);
		return undefined;
	}

	if (!exactKeys(value, FUNCTION_METRICS_MINUTE_FIELDS, path, issues)) return undefined;

	const functionIndex = readCount(value.function_index, `${path}.function_index`, issues);
	const executionTypeIndex = readCount(
		value.execution_type_index,
		`${path}.execution_type_index`,
		issues,
	);
	const bucketStart =
		typeof value.bucket_start === 'string'
			? parseFunctionMetricsBucketStart(value.bucket_start)
			: undefined;

	if (typeof value.bucket_start !== 'string' || bucketStart === undefined) {
		issues.add('invalid_bucket_start', `${path}.bucket_start`);
	}

	const started = readCount(value.started_calls, `${path}.started_calls`, issues);
	const completed = readCount(value.completed_calls, `${path}.completed_calls`, issues);
	const failed = readCount(value.failed_calls, `${path}.failed_calls`, issues);
	const sampleCount = readCount(
		value.duration_sample_count,
		`${path}.duration_sample_count`,
		issues,
	);
	const sampleSum = readDuration(
		value.duration_sample_sum_us,
		`${path}.duration_sample_sum_us`,
		issues,
	);
	const sampleMin = readNullableDuration(
		value.duration_sample_min_us,
		`${path}.duration_sample_min_us`,
		issues,
	);
	const sampleMax = readNullableDuration(
		value.duration_sample_max_us,
		`${path}.duration_sample_max_us`,
		issues,
	);
	const histogram = readHistogram(value.duration_histogram, `${path}.duration_histogram`, issues);
	const invalidTiming = readCount(
		value.invalid_timing_count,
		`${path}.invalid_timing_count`,
		issues,
	);

	if (
		functionIndex === undefined ||
		executionTypeIndex === undefined ||
		bucketStart === undefined ||
		typeof value.bucket_start !== 'string' ||
		started === undefined ||
		completed === undefined ||
		failed === undefined ||
		sampleCount === undefined ||
		sampleSum === undefined ||
		sampleMin === undefined ||
		sampleMax === undefined ||
		histogram === undefined ||
		invalidTiming === undefined
	) {
		return undefined;
	}

	if (failed > completed) {
		issues.add('failed_exceeds_completed', `${path}.failed_calls`);
	}

	checkTiming(
		path,
		format,
		completed,
		sampleCount,
		sampleSum,
		sampleMin,
		sampleMax,
		histogram,
		invalidTiming,
		issues,
	);

	return {
		function_index: functionIndex,
		execution_type_index: executionTypeIndex,
		bucket_start: value.bucket_start,
		started_calls: started,
		completed_calls: completed,
		failed_calls: failed,
		duration_sample_count: sampleCount,
		duration_sample_sum_us: sampleSum,
		duration_sample_min_us: sampleMin,
		duration_sample_max_us: sampleMax,
		duration_histogram: histogram,
		invalid_timing_count: invalidTiming,
	};
};
