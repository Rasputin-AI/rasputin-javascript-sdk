import {
	FUNCTION_METRICS_BUCKET_LATENESS_MS,
	FUNCTION_METRICS_FUTURE_SKEW_MS,
	FUNCTION_METRICS_MINUTE_MS,
} from './function-metrics-limits';

const BUCKET_START_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/;

export const parseFunctionMetricsBucketStart = (value: string): number | undefined => {
	if (!BUCKET_START_PATTERN.test(value)) return undefined;

	const parsed = Date.parse(value);
	if (Number.isNaN(parsed) || new Date(parsed).toISOString() !== value) return undefined;

	return parsed;
};

export const isFunctionMetricsBucketInWindow = (
	bucketStartMs: number,
	observedAtMs: number,
): boolean =>
	bucketStartMs <= observedAtMs + FUNCTION_METRICS_FUTURE_SKEW_MS &&
	observedAtMs <= bucketStartMs + FUNCTION_METRICS_MINUTE_MS + FUNCTION_METRICS_BUCKET_LATENESS_MS;
