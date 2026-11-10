/**
 * Per-chunk caps are tighter than the collector series budget. A full
 * 295-cell histogram on every active series does not fit in one upload.
 */
export const FUNCTION_METRICS_SCHEMA_VERSION = 1;
export const FUNCTION_IDENTITY_VERSION = 1;
export const FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT = 295;
export const FUNCTION_METRICS_HISTOGRAM_FINITE_BOUNDS = 293;

export const FUNCTION_METRICS_MAX_DECODED_BYTES = 2 * 1024 * 1024;
export const FUNCTION_METRICS_MAX_FUNCTIONS = 512;
export const FUNCTION_METRICS_MAX_EXECUTION_TYPES = 64;
export const FUNCTION_METRICS_MAX_MINUTE_ROWS = 2_048;
export const FUNCTION_METRICS_MAX_COVERED_BUCKETS = 10;

export const FUNCTION_METRICS_MAX_ACTIVE_SERIES = 4_096;
export const FUNCTION_METRICS_MAX_STATE_BYTES = 16 * 1024 * 1024;
export const FUNCTION_METRICS_MAX_BUFFERED_MS = 10 * 60_000;

export const FUNCTION_METRICS_MINUTE_MS = 60_000;
/** Accept a minute until this long after it closes. */
export const FUNCTION_METRICS_BUCKET_LATENESS_MS = 10 * 60_000;
/** How far a bucket start may sit ahead of the server clock. */
export const FUNCTION_METRICS_FUTURE_SKEW_MS = 60_000;

export const FUNCTION_METRICS_MAX_PATH_LENGTH = 512;
export const FUNCTION_METRICS_MAX_BINDING_LENGTH = 256;
export const FUNCTION_METRICS_MAX_SCOPES = 32;
export const FUNCTION_METRICS_MAX_PACKAGE_NAME_LENGTH = 214;
export const FUNCTION_METRICS_MAX_RUNTIME_ID_LENGTH = 128;
export const FUNCTION_METRICS_MAX_SOURCE_POSITION = 1_000_000;

/** Same bound as execution type keys (`http:METHOD:route`, `job:name`, …). */
export const FUNCTION_METRICS_MAX_EXECUTION_KEY_LENGTH = 256;

export const FUNCTION_METRICS_MEASUREMENT_FORMAT = 'timing_full_v1';
export const FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT = 'timing_sampled_v1';

export const FUNCTION_METRICS_MEASUREMENT_FORMATS = [
	FUNCTION_METRICS_MEASUREMENT_FORMAT,
	FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT,
] as const;

export type FunctionMetricsMeasurementFormat =
	(typeof FUNCTION_METRICS_MEASUREMENT_FORMATS)[number];

export const isFunctionMetricsMeasurementFormat = (
	value: unknown,
): value is FunctionMetricsMeasurementFormat =>
	value === FUNCTION_METRICS_MEASUREMENT_FORMAT ||
	value === FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT;
