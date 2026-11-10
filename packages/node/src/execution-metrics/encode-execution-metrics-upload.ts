import {
	type ExecutionMetricsBatch,
	type ExecutionMetricsMinute,
	encodeJsonRequestBodyAsync,
	FUNCTION_METRICS_BUCKET_LATENESS_MS,
	FUNCTION_METRICS_MAX_DECODED_BYTES,
	FUNCTION_METRICS_MINUTE_MS,
	type FunctionMetricsCoverage,
	parseFunctionMetricsBucketStart,
} from '@rasputin-ai/core';
import { newExecutionMetricsBatchId } from './execution-metrics-batches';

export type EncodedExecutionMetricsUpload = {
	decodedBytes: Uint8Array;
	body: string | Uint8Array<ArrayBuffer>;
	gzip: boolean;
	batchId: string;
	expiresAtMs: number;
};

type CoverageLoss = Pick<FunctionMetricsCoverage, 'dropped_unexportable' | 'dropped_queue_budget'>;

const minuteMarks = (minute: ExecutionMetricsMinute): number => {
	const next = minute.started_executions + minute.completed_executions;
	return Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
};

const expiresAtMsFor = (batch: ExecutionMetricsBatch, nowMs: number): number => {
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
	source: ExecutionMetricsBatch,
	minutes: readonly ExecutionMetricsMinute[],
	coverage: FunctionMetricsCoverage,
	batchId: string,
): ExecutionMetricsBatch => {
	const typeIndexes = new Map<number, number>();
	const executionTypes: ExecutionMetricsBatch['execution_types'] = [];
	const remappedMinutes: ExecutionMetricsMinute[] = [];

	for (const minute of minutes) {
		let executionTypeIndex = typeIndexes.get(minute.execution_type_index);
		if (executionTypeIndex === undefined) {
			const entry = source.execution_types[minute.execution_type_index];
			if (!entry) continue;
			executionTypeIndex = executionTypes.length;
			typeIndexes.set(minute.execution_type_index, executionTypeIndex);
			executionTypes.push(entry);
		}

		remappedMinutes.push({ ...minute, execution_type_index: executionTypeIndex });
	}

	const covered = [...new Set(remappedMinutes.map((minute) => minute.bucket_start))].sort();
	return {
		...source,
		batch_id: batchId,
		execution_types: executionTypes,
		minutes: remappedMinutes,
		coverage: { ...coverage, covered_bucket_starts: covered },
	};
};

const withLoss = (batch: ExecutionMetricsBatch, loss: CoverageLoss): ExecutionMetricsBatch => ({
	...batch,
	coverage: {
		...batch.coverage,
		dropped_unexportable: batch.coverage.dropped_unexportable + loss.dropped_unexportable,
		dropped_queue_budget: batch.coverage.dropped_queue_budget + loss.dropped_queue_budget,
	},
});

const encodeOne = async (
	batch: ExecutionMetricsBatch,
	nowMs: number,
	signal?: AbortSignal,
): Promise<EncodedExecutionMetricsUpload | undefined> => {
	const decodedBytes = new TextEncoder().encode(JSON.stringify(batch));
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
	batch: ExecutionMetricsBatch,
	nowMs: number,
	signal?: AbortSignal,
): Promise<{ uploads: EncodedExecutionMetricsUpload[]; droppedUnexportable: number }> => {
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
		newExecutionMetricsBatchId(),
	);
	const left = await encodeFitting(first, nowMs, signal);
	const right = await encodeFitting(rest, nowMs, signal);
	return {
		uploads: [...left.uploads, ...right.uploads],
		droppedUnexportable: left.droppedUnexportable + right.droppedUnexportable,
	};
};

export const encodeExecutionMetricsUploads = async (
	batches: readonly ExecutionMetricsBatch[],
	input: {
		nowMs: number;
		queueDrops?: number;
		signal?: AbortSignal;
	},
): Promise<EncodedExecutionMetricsUpload[]> => {
	const uploads: EncodedExecutionMetricsUpload[] = [];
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
