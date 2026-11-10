import type { RasputinEnvironment } from '../environment';
import type { FunctionMetricsMeasurementFormat } from '../function-metrics/function-metrics-limits';
import type {
	FunctionMetricsCoverage,
	FunctionMetricsExecutionType,
} from '../function-metrics/function-metrics-wire';
import type { EXECUTION_METRICS_SCHEMA_VERSION } from './execution-metrics-schema-version';

/**
 * One execution scope is one execution. run() may be called many times;
 * finish() records completion once.
 *
 * started_executions uses the minute when the execution type first becomes
 * known. completed_executions, failed_executions, and duration use the minute
 * when finish() first runs. Those minutes can differ for long-running work.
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
