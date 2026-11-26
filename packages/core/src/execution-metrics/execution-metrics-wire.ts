import type { RasputinEnvironment } from '../environment';
import type { FunctionMetricsMeasurementFormat } from '../function-metrics/function-metrics-limits';
import type {
	FunctionMetricsCoverage,
	FunctionMetricsExecutionType,
} from '../function-metrics/function-metrics-wire';
import type { EXECUTION_METRICS_SCHEMA_VERSION } from './execution-metrics-schema-version';

/**
 * One execution scope is one execution. run() may be called many times.
 * Start is recorded in the original minute once a final key is known: named
 * identities at entry, HTTP after the final route. finish() records
 * completion, outcome, and duration samples in the finish minute. Elapsed
 * time uses the original start timestamp.
 *
 * A failed execution observed an error, threw from run(), or finished with
 * HTTP status >= 500. Child-function failures are not summed.
 *
 * timing_full_v1 times every completion: duration_sample_count +
 * invalid_timing_count equals completed_executions. timing_sampled_v1 may
 * leave completions unmeasured; that gap is not invalid_timing_count.
 * Execution counts are never sampled.
 */
export type ExecutionMetricsMinute = {
	execution_type_index: number;
	bucket_start: string;
	started_executions: number;
	completed_executions: number;
	failed_executions: number;
	duration_sample_count: number;
	duration_sample_sum_us: number;
	duration_sample_min_us: number | null;
	duration_sample_max_us: number | null;
	duration_histogram: Array<[number, number]>;
	invalid_timing_count: number;
};

export type ExecutionMetricsBatch = {
	schema_version: typeof EXECUTION_METRICS_SCHEMA_VERSION;
	measurement_format: FunctionMetricsMeasurementFormat;
	producer_id: string;
	batch_id: string;
	environment: RasputinEnvironment;
	release: string;
	execution_types: FunctionMetricsExecutionType[];
	minutes: ExecutionMetricsMinute[];
	coverage: FunctionMetricsCoverage;
};
