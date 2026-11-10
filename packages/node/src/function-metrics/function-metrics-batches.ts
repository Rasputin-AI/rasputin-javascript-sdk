import { randomUUID } from 'node:crypto';
import {
	FUNCTION_METRICS_SCHEMA_VERSION,
	type FunctionMetricsBatch,
	type FunctionMetricsCoverage,
	type FunctionMetricsDeclaration,
	type FunctionMetricsMeasurementFormat,
	type FunctionMetricsMinute,
	type RasputinEnvironment,
} from '@rasputin-ai/core';

export type FunctionMetricsSeries = {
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

export type FunctionMetricsMinuteTable = Map<number, Map<number, FunctionMetricsSeries>>;

export type QueuedFunctionMetricsMinute = {
	minute: number;
	series: FunctionMetricsMinuteTable;
	bytes: number;
};

export type FunctionMetricsBatchDraft = {
	environment: RasputinEnvironment;
	release: string;
	producerId: string;
	batchId: () => string;
	maxFunctions: number;
	maxExecutionTypes: number;
	maxMinuteRows: number;
	functions: readonly FunctionMetricsDeclaration[];
	executionKeys: readonly string[];
	queued: readonly QueuedFunctionMetricsMinute[];
	coverage: FunctionMetricsCoverage;
	measurementFormat: FunctionMetricsMeasurementFormat;
};

type DraftRow = {
	minute: number;
	functionHandle: number;
	executionHandle: number;
	series: FunctionMetricsSeries;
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

const toMinute = (
	row: DraftRow,
	functionIndex: number,
	executionTypeIndex: number,
): FunctionMetricsMinute => ({
	function_index: functionIndex,
	execution_type_index: executionTypeIndex,
	bucket_start: bucketStart(row.minute),
	started_calls: row.series.started,
	completed_calls: row.series.completed,
	failed_calls: row.series.failed,
	duration_sample_count: row.series.sampleCount,
	duration_sample_sum_us: row.series.sampleSumUs,
	duration_sample_min_us: row.series.sampleMinUs,
	duration_sample_max_us: row.series.sampleMaxUs,
	duration_histogram: sparseHistogram(row.series.histogram),
	invalid_timing_count: row.series.invalidTiming,
});

const rowsFromQueue = (queued: readonly QueuedFunctionMetricsMinute[]): DraftRow[] => {
	const rows: DraftRow[] = [];

	for (const queuedMinute of queued) {
		for (const [functionHandle, byExecution] of queuedMinute.series) {
			for (const [executionHandle, series] of byExecution) {
				rows.push({
					minute: queuedMinute.minute,
					functionHandle,
					executionHandle,
					series,
				});
			}
		}
	}

	rows.sort((left, right) => {
		if (left.minute !== right.minute) return left.minute - right.minute;
		if (left.functionHandle !== right.functionHandle) {
			return left.functionHandle - right.functionHandle;
		}
		return left.executionHandle - right.executionHandle;
	});

	return rows;
};

const chunkRows = (
	rows: readonly DraftRow[],
	maxFunctions: number,
	maxExecutionTypes: number,
	maxMinuteRows: number,
): DraftRow[][] => {
	const chunks: DraftRow[][] = [];
	let current: DraftRow[] = [];
	let functions = new Set<number>();
	let executionTypes = new Set<number>();

	const flush = () => {
		if (current.length === 0) return;
		chunks.push(current);
		current = [];
		functions = new Set();
		executionTypes = new Set();
	};

	for (const row of rows) {
		const nextFunctions = functions.has(row.functionHandle) ? functions.size : functions.size + 1;
		const nextTypes = executionTypes.has(row.executionHandle)
			? executionTypes.size
			: executionTypes.size + 1;
		const rowWouldOverflow =
			current.length >= maxMinuteRows ||
			nextFunctions > maxFunctions ||
			nextTypes > maxExecutionTypes;

		if (rowWouldOverflow) flush();

		current.push(row);
		functions.add(row.functionHandle);
		executionTypes.add(row.executionHandle);
	}

	flush();
	return chunks;
};

const batchForChunk = (
	draft: FunctionMetricsBatchDraft,
	rows: readonly DraftRow[],
	coverage: FunctionMetricsCoverage,
): FunctionMetricsBatch => {
	const functionIndexes = new Map<number, number>();
	const executionIndexes = new Map<number, number>();
	const functions: FunctionMetricsDeclaration[] = [];
	const executionTypes: FunctionMetricsBatch['execution_types'] = [];
	const minutes: FunctionMetricsMinute[] = [];

	for (const row of rows) {
		let functionIndex = functionIndexes.get(row.functionHandle);
		if (functionIndex === undefined) {
			const declaration = draft.functions[row.functionHandle];
			if (!declaration) continue;
			functionIndex = functions.length;
			functionIndexes.set(row.functionHandle, functionIndex);
			functions.push(declaration);
		}

		let executionTypeIndex = executionIndexes.get(row.executionHandle);
		if (executionTypeIndex === undefined) {
			const executionKey = draft.executionKeys[row.executionHandle];
			if (!executionKey) continue;
			executionTypeIndex = executionTypes.length;
			executionIndexes.set(row.executionHandle, executionTypeIndex);
			executionTypes.push({ execution_key: executionKey });
		}

		minutes.push(toMinute(row, functionIndex, executionTypeIndex));
	}

	const covered = [...new Set(minutes.map((minute) => minute.bucket_start))].sort();

	return {
		schema_version: FUNCTION_METRICS_SCHEMA_VERSION,
		measurement_format: draft.measurementFormat,
		producer_id: draft.producerId,
		batch_id: draft.batchId(),
		environment: draft.environment,
		release: draft.release,
		functions,
		execution_types: executionTypes,
		minutes,
		coverage: { ...coverage, covered_bucket_starts: covered },
	};
};

export const functionMetricsBatchesFromQueue = (
	draft: FunctionMetricsBatchDraft,
): FunctionMetricsBatch[] => {
	const rows = rowsFromQueue(draft.queued);
	if (rows.length === 0) {
		const hasLoss = Object.entries(draft.coverage).some(([key, value]) => {
			return key !== 'covered_bucket_starts' && typeof value === 'number' && value > 0;
		});
		if (!hasLoss) return [];

		return [
			{
				schema_version: FUNCTION_METRICS_SCHEMA_VERSION,
				measurement_format: draft.measurementFormat,
				producer_id: draft.producerId,
				batch_id: draft.batchId(),
				environment: draft.environment,
				release: draft.release,
				functions: [],
				execution_types: [],
				minutes: [],
				coverage: draft.coverage,
			},
		];
	}

	const chunks = chunkRows(rows, draft.maxFunctions, draft.maxExecutionTypes, draft.maxMinuteRows);

	return chunks.map((chunk, index) =>
		batchForChunk(draft, chunk, index === 0 ? draft.coverage : emptyCoverage([])),
	);
};

export const newFunctionMetricsBatchId = (): string => randomUUID();
