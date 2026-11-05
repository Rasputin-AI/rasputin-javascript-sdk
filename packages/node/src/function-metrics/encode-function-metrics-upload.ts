import {
	encodeFunctionMetricsBatch,
	encodeJsonRequestBodyAsync,
	FUNCTION_METRICS_BUCKET_LATENESS_MS,
	FUNCTION_METRICS_MAX_DECODED_BYTES,
	FUNCTION_METRICS_MINUTE_MS,
	type FunctionMetricsBatch,
	type FunctionMetricsCoverage,
	type FunctionMetricsMinute,
	parseFunctionMetricsBucketStart,
} from '@rasputin-ai/core';
import { newFunctionMetricsBatchId } from './function-metrics-batches';

export type EncodedFunctionMetricsUpload = {
	decodedBytes: Uint8Array;
	body: string | Uint8Array<ArrayBuffer>;
	gzip: boolean;
	batchId: string;
	expiresAtMs: number;
};

type CoverageLoss = Pick<FunctionMetricsCoverage, 'dropped_unexportable' | 'dropped_queue_budget'>;

const minuteMarks = (minute: FunctionMetricsMinute): number => {
	const next = minute.started_calls + minute.completed_calls;
	return Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
};

const expiresAtMsFor = (batch: FunctionMetricsBatch, nowMs: number): number => {
	let oldest: number | undefined;
	for (const start of batch.coverage.covered_bucket_starts) {
		const bucket = parseFunctionMetricsBucketStart(start);
		if (bucket === undefined) continue;
		if (oldest === undefined || bucket < oldest) oldest = bucket;
	}
	if (oldest === undefined) return nowMs + FUNCTION_METRICS_BUCKET_LATENESS_MS;
	return oldest + FUNCTION_METRICS_MINUTE_MS + FUNCTION_METRICS_BUCKET_LATENESS_MS;
};

const zeroLossCoverage = (coverage: FunctionMetricsCoverage): FunctionMetricsCoverage => ({
	...coverage,
	skipped_unresolved_execution_type: 0,
	dropped_active_series: 0,
	dropped_byte_budget: 0,
	dropped_queue_budget: 0,
	dropped_late_completion: 0,
	dropped_unexportable: 0,
});

const projectMinutes = (
	source: FunctionMetricsBatch,
	minutes: readonly FunctionMetricsMinute[],
	coverage: FunctionMetricsCoverage,
	batchId: string,
): FunctionMetricsBatch => {
	const functionIndexes = new Map<number, number>();
	const typeIndexes = new Map<number, number>();
	const functions: FunctionMetricsBatch['functions'] = [];
	const executionTypes: FunctionMetricsBatch['execution_types'] = [];
	const remapped: FunctionMetricsMinute[] = [];

	for (const minute of minutes) {
		let functionIndex = functionIndexes.get(minute.function_index);
		if (functionIndex === undefined) {
			const declaration = source.functions[minute.function_index];
			if (!declaration) continue;
			functionIndex = functions.length;
			functionIndexes.set(minute.function_index, functionIndex);
			functions.push(declaration);
		}

		let executionTypeIndex = typeIndexes.get(minute.execution_type_index);
		if (executionTypeIndex === undefined) {
			const entry = source.execution_types[minute.execution_type_index];
			if (!entry) continue;
			executionTypeIndex = executionTypes.length;
			typeIndexes.set(minute.execution_type_index, executionTypeIndex);
			executionTypes.push(entry);
		}

		remapped.push({
			...minute,
			function_index: functionIndex,
			execution_type_index: executionTypeIndex,
		});
	}

	const covered = [...new Set(remapped.map((minute) => minute.bucket_start))].sort();
	return {
		...source,
		batch_id: batchId,
		functions,
		execution_types: executionTypes,
		minutes: remapped,
		coverage: { ...coverage, covered_bucket_starts: covered },
	};
};

const withLoss = (batch: FunctionMetricsBatch, loss: CoverageLoss): FunctionMetricsBatch => ({
	...batch,
	coverage: {
		...batch.coverage,
		dropped_unexportable: batch.coverage.dropped_unexportable + loss.dropped_unexportable,
		dropped_queue_budget: batch.coverage.dropped_queue_budget + loss.dropped_queue_budget,
	},
});

const encodeOne = async (
	batch: FunctionMetricsBatch,
	nowMs: number,
	signal?: AbortSignal,
): Promise<EncodedFunctionMetricsUpload | undefined> => {
	const decodedBytes = encodeFunctionMetricsBatch(batch);
	if (decodedBytes.byteLength > FUNCTION_METRICS_MAX_DECODED_BYTES) return undefined;

	const encoded = await encodeJsonRequestBodyAsync(decodedBytes, undefined, signal);
	return {
		decodedBytes,
		body: encoded.body,
		gzip: encoded.gzip,
		batchId: batch.batch_id,
		expiresAtMs: expiresAtMsFor(batch, nowMs),
	};
};

const encodeFitting = async (
	batch: FunctionMetricsBatch,
	nowMs: number,
	signal?: AbortSignal,
): Promise<{ uploads: EncodedFunctionMetricsUpload[]; droppedUnexportable: number }> => {
	const encoded = await encodeOne(batch, nowMs, signal);
	if (encoded) return { uploads: [encoded], droppedUnexportable: 0 };
	if (batch.minutes.length <= 1) {
		return {
			uploads: [],
			droppedUnexportable: batch.minutes.reduce((sum, minute) => sum + minuteMarks(minute), 0),
		};
	}

	const mid = Math.ceil(batch.minutes.length / 2);
	const first = projectMinutes(batch, batch.minutes.slice(0, mid), batch.coverage, batch.batch_id);
	const rest = projectMinutes(
		batch,
		batch.minutes.slice(mid),
		zeroLossCoverage(batch.coverage),
		newFunctionMetricsBatchId(),
	);
	const left = await encodeFitting(first, nowMs, signal);
	const right = await encodeFitting(rest, nowMs, signal);
	return {
		uploads: [...left.uploads, ...right.uploads],
		droppedUnexportable: left.droppedUnexportable + right.droppedUnexportable,
	};
};

export const encodeFunctionMetricsUploads = async (
	batches: readonly FunctionMetricsBatch[],
	input: {
		nowMs: number;
		queueDrops?: number;
		signal?: AbortSignal;
	},
): Promise<EncodedFunctionMetricsUpload[]> => {
	const uploads: EncodedFunctionMetricsUpload[] = [];
	let extra: CoverageLoss = {
		dropped_unexportable: 0,
		dropped_queue_budget: input.queueDrops ?? 0,
	};

	for (const batch of batches) {
		const fitted = await encodeFitting(withLoss(batch, extra), input.nowMs, input.signal);
		extra = { dropped_unexportable: fitted.droppedUnexportable, dropped_queue_budget: 0 };
		uploads.push(...fitted.uploads);
	}

	return uploads;
};
