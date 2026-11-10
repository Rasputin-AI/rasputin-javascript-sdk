import {
	FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT,
	FUNCTION_METRICS_HISTOGRAM_FINITE_BOUNDS,
} from './function-metrics-limits';

/**
 * Layout shared by `timing_full_v1` and `timing_sampled_v1`. Bucket 0 is
 * exact 0µs. Bucket k+1 is (previous, 2^(k/8)] for k = 0..292. The last
 * bucket is overflow. Upper edges are inclusive. A layout change needs a
 * new format id.
 */
const UPPER_BOUND_US: readonly number[] = Array.from(
	{ length: FUNCTION_METRICS_HISTOGRAM_FINITE_BOUNDS },
	(_, index) => 2 ** (index / 8),
);

export const functionMetricsHistogramUpperBoundUs = (index: number): number | undefined => {
	if (!Number.isInteger(index) || index < 0 || index >= UPPER_BOUND_US.length) return undefined;
	return UPPER_BOUND_US[index];
};

/** Bucket index, or undefined when the duration cannot be placed. */
export const durationHistogramBucket = (durationUs: number): number | undefined => {
	if (typeof durationUs !== 'number' || !Number.isFinite(durationUs) || durationUs < 0) {
		return undefined;
	}
	if (durationUs === 0) return 0;

	let low = 0;
	let high = UPPER_BOUND_US.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		const upper = UPPER_BOUND_US[mid];
		if (upper !== undefined && durationUs <= upper) high = mid;
		else low = mid + 1;
	}

	return low === UPPER_BOUND_US.length ? FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT - 1 : low + 1;
};
