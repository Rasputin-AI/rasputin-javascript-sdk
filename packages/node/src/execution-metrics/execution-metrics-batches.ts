import { randomUUID } from 'node:crypto';
import {
	EXECUTION_METRICS_SCHEMA_VERSION,
	type ExecutionMetricsBatch,
	type ExecutionMetricsMinute,
	type FunctionMetricsCoverage,
	type FunctionMetricsMeasurementFormat,
	type RasputinEnvironment,
} from '@rasputin-ai/core';

export type ExecutionMetricsSeries = {
	started: number;
	completed: number;
	failed: number;
	sampleCount: number;
	sampleSumUs: number;
	sampleMinUs: number | null;
	sampleMaxUs: number | null;
	invalidTiming: number;
	histogram: Uint32Array;
	bytes: number;
};

export type ExecutionMetricsMinuteTable = Map<number, ExecutionMetricsSeries>;

export type QueuedExecutionMetricsMinute = {
	minute: number;
	series: ExecutionMetricsMinuteTable;
	bytes: number;
};

export type ExecutionMetricsBatchDraft = {
	environment: RasputinEnvironment;
	release: string;
	producerId: string;
	batchId: () => string;
	maxExecutionTypes: number;
	maxMinuteRows: number;
	executionKeys: readonly string[];
	queued: readonly QueuedExecutionMetricsMinute[];
	coverage: FunctionMetricsCoverage;
	measurementFormat: FunctionMetricsMeasurementFormat;
};

type DraftUnit = {
	minute: number;
	executionHandle: number;
	series: ExecutionMetricsSeries;
};

const emptyCoverage = (buckets: string[]): FunctionMetricsCoverage => ({
	covered_bucket_starts: buckets,
	skipped_unresolved_execution_type: 0,
	dropped_active_series: 0,
	dropped_byte_budget: 0,
	dropped_queue_budget: 0,
	dropped_late_completion: 0,
	dropped_unexportable: 0,
});

const bucketStart = (minute: number): string => new Date(minute * 60_000).toISOString();

const sparseHistogram = (histogram: Uint32Array): Array<[number, number]> => {
	const cells: Array<[number, number]> = [];
	for (let index = 0; index < histogram.length; index += 1) {
		const count = histogram[index] ?? 0;
		if (count > 0) cells.push([index, count]);
	}

	return cells;
};

const toMinute = (unit: DraftUnit, executionTypeIndex: number): ExecutionMetricsMinute => ({
	execution_type_index: executionTypeIndex,
	bucket_start: bucketStart(unit.minute),
	started_executions: unit.series.started,
	completed_executions: unit.series.completed,
	failed_executions: unit.series.failed,
	duration_sample_count: unit.series.sampleCount,
	duration_sample_sum_us: unit.series.sampleSumUs,
	duration_sample_min_us: unit.series.sampleMinUs,
	duration_sample_max_us: unit.series.sampleMaxUs,
	duration_histogram: sparseHistogram(unit.series.histogram),
	invalid_timing_count: unit.series.invalidTiming,
});

const unitsFromQueue = (queued: readonly QueuedExecutionMetricsMinute[]): DraftUnit[] => {
	const units: DraftUnit[] = [];

	for (const queuedMinute of queued) {
		for (const [executionHandle, series] of queuedMinute.series) {
			units.push({ minute: queuedMinute.minute, executionHandle, series });
		}
	}

	units.sort((left, right) => {
		if (left.minute !== right.minute) return left.minute - right.minute;
		return left.executionHandle - right.executionHandle;
	});

	return units;
};

const unitMarks = (series: ExecutionMetricsSeries): number => {
	const next = series.started + series.completed;
	return Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
};

const chunkUnits = (
	units: readonly DraftUnit[],
	maxExecutionTypes: number,
	maxMinuteRows: number,
): { chunks: DraftUnit[][]; droppedUnexportable: number } => {
	const chunks: DraftUnit[][] = [];
	let current: DraftUnit[] = [];
	let executionTypes = new Set<number>();
	let droppedUnexportable = 0;

	const flush = () => {
		if (current.length === 0) return;
		chunks.push(current);
		current = [];
		executionTypes = new Set();
	};

	for (const unit of units) {
		if (maxMinuteRows < 1) {
			droppedUnexportable += unitMarks(unit.series);
			continue;
		}

		const nextTypes = executionTypes.has(unit.executionHandle)
			? executionTypes.size
			: executionTypes.size + 1;
		if (current.length >= maxMinuteRows || nextTypes > maxExecutionTypes) flush();

		current.push(unit);
		executionTypes.add(unit.executionHandle);
	}

	flush();
	return { chunks, droppedUnexportable };
};

const batchForChunk = (
	draft: ExecutionMetricsBatchDraft,
	units: readonly DraftUnit[],
	coverage: FunctionMetricsCoverage,
): ExecutionMetricsBatch => {
	const executionIndexes = new Map<number, number>();
	const executionTypes: ExecutionMetricsBatch['execution_types'] = [];
	const minutes: ExecutionMetricsMinute[] = [];

	for (const unit of units) {
		let executionTypeIndex = executionIndexes.get(unit.executionHandle);
		if (executionTypeIndex === undefined) {
			const executionKey = draft.executionKeys[unit.executionHandle];
			if (!executionKey) continue;
			executionTypeIndex = executionTypes.length;
			executionIndexes.set(unit.executionHandle, executionTypeIndex);
			executionTypes.push({ execution_key: executionKey });
		}

		minutes.push(toMinute(unit, executionTypeIndex));
	}

	const covered = [...new Set(minutes.map((minute) => minute.bucket_start))].sort();

	return {
		schema_version: EXECUTION_METRICS_SCHEMA_VERSION,
		measurement_format: draft.measurementFormat,
		producer_id: draft.producerId,
		batch_id: draft.batchId(),
		environment: draft.environment,
		release: draft.release,
		execution_types: executionTypes,
		minutes,
		coverage: { ...coverage, covered_bucket_starts: covered },
	};
};

const lossOnlyBatch = (
	draft: ExecutionMetricsBatchDraft,
	coverage: FunctionMetricsCoverage,
): ExecutionMetricsBatch => ({
	schema_version: EXECUTION_METRICS_SCHEMA_VERSION,
	measurement_format: draft.measurementFormat,
	producer_id: draft.producerId,
	batch_id: draft.batchId(),
	environment: draft.environment,
	release: draft.release,
	execution_types: [],
	minutes: [],
	coverage,
});

export const executionMetricsBatchesFromQueue = (
	draft: ExecutionMetricsBatchDraft,
): ExecutionMetricsBatch[] => {
	const units = unitsFromQueue(draft.queued);
	const { chunks, droppedUnexportable } = chunkUnits(
		units,
		draft.maxExecutionTypes,
		draft.maxMinuteRows,
	);
	const coverage = {
		...draft.coverage,
		dropped_unexportable: draft.coverage.dropped_unexportable + droppedUnexportable,
	};

	if (chunks.length === 0) {
		const hasLoss = Object.entries(coverage).some(([key, value]) => {
			return key !== 'covered_bucket_starts' && typeof value === 'number' && value > 0;
		});
		return hasLoss ? [lossOnlyBatch(draft, coverage)] : [];
	}

	return chunks.map((chunk, index) =>
		batchForChunk(draft, chunk, index === 0 ? coverage : emptyCoverage([])),
	);
};

export const newExecutionMetricsBatchId = (): string => randomUUID();
