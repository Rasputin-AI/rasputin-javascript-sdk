import { addCount, addDuration } from './function-metrics-parse';
import type { FunctionMetricsMinute } from './function-metrics-wire';

const mergeHistogram = (
	left: readonly (readonly [number, number])[],
	right: readonly (readonly [number, number])[],
): Array<[number, number]> | undefined => {
	const counts = new Map<number, number>();

	for (const cells of [left, right]) {
		for (const cell of cells) {
			const index = cell[0];
			const count = cell[1];
			const sum = addCount(counts.get(index) ?? 0, count);
			if (sum === undefined) return undefined;
			counts.set(index, sum);
		}
	}

	return [...counts.entries()].sort((leftCell, rightCell) => leftCell[0] - rightCell[0]);
};

const mergeBound = (
	left: number | null,
	right: number | null,
	pick: (left: number, right: number) => number,
): number | null => {
	if (left === null) return right;
	if (right === null) return left;
	return pick(left, right);
};

const copyMinute = (row: FunctionMetricsMinute): FunctionMetricsMinute => ({
	...row,
	duration_histogram: row.duration_histogram.map((cell) => [cell[0], cell[1]]),
});

const minuteKey = (row: FunctionMetricsMinute): string =>
	`${row.function_index}\0${row.execution_type_index}\0${row.bucket_start}`;

const compareMinutes = (left: FunctionMetricsMinute, right: FunctionMetricsMinute): number => {
	if (left.function_index !== right.function_index) {
		return left.function_index - right.function_index;
	}
	if (left.execution_type_index !== right.execution_type_index) {
		return left.execution_type_index - right.execution_type_index;
	}
	if (left.bucket_start < right.bucket_start) return -1;
	if (left.bucket_start > right.bucket_start) return 1;
	return 0;
};

/** Combine repeated minute keys. Callers still upsert once per merged key. */
export const coalesceFunctionMetricMinutes = (
	rows: readonly FunctionMetricsMinute[],
): { ok: true; rows: FunctionMetricsMinute[] } | { ok: false; code: 'integer_overflow' } => {
	const groups = new Map<string, FunctionMetricsMinute>();

	for (const row of rows) {
		const key = minuteKey(row);
		const existing = groups.get(key);
		if (!existing) {
			groups.set(key, copyMinute(row));
			continue;
		}

		const started = addCount(existing.started_calls, row.started_calls);
		const completed = addCount(existing.completed_calls, row.completed_calls);
		const failed = addCount(existing.failed_calls, row.failed_calls);
		const sampleCount = addCount(existing.duration_sample_count, row.duration_sample_count);
		const invalidTiming = addCount(existing.invalid_timing_count, row.invalid_timing_count);
		const sampleSum = addDuration(existing.duration_sample_sum_us, row.duration_sample_sum_us);
		const histogram = mergeHistogram(existing.duration_histogram, row.duration_histogram);

		if (
			started === undefined ||
			completed === undefined ||
			failed === undefined ||
			sampleCount === undefined ||
			invalidTiming === undefined ||
			sampleSum === undefined ||
			!histogram
		) {
			return { ok: false, code: 'integer_overflow' };
		}

		groups.set(key, {
			...existing,
			started_calls: started,
			completed_calls: completed,
			failed_calls: failed,
			duration_sample_count: sampleCount,
			invalid_timing_count: invalidTiming,
			duration_sample_sum_us: sampleSum,
			duration_sample_min_us: mergeBound(
				existing.duration_sample_min_us,
				row.duration_sample_min_us,
				Math.min,
			),
			duration_sample_max_us: mergeBound(
				existing.duration_sample_max_us,
				row.duration_sample_max_us,
				Math.max,
			),
			duration_histogram: histogram,
		});
	}

	return { ok: true, rows: [...groups.values()].sort(compareMinutes) };
};
