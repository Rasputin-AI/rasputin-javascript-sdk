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

type CoverageLoss = Pick<
	FunctionMetricsCoverage,
	'dropped_unexportable' | 'dropped_queue_budget' | 'dropped_late_completion'
>;

const minuteMarks = (minute: ExecutionMetricsMinute): number => {
	const next = minute.started_executions + minute.completed_executions;
	return Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
};

const bucketExpiresAtMs = (bucketStart: string): number | undefined => {
	const bucket = parseFunctionMetricsBucketStart(bucketStart);
	if (bucket === undefined) return undefined;
	return bucket + FUNCTION_METRICS_MINUTE_MS + FUNCTION_METRICS_BUCKET_LATENESS_MS;
};

const expiresAtMsFor = (batch: ExecutionMetricsBatch, nowMs: number): number => {
	let earliest: number | undefined;
	for (const start of batch.coverage.covered_bucket_starts) {
		const expires = bucketExpiresAtMs(start);
		if (expires === undefined) continue;
		if (earliest === undefined || expires < earliest) earliest = expires;
	}

	if (earliest === undefined) return nowMs + FUNCTION_METRICS_BUCKET_LATENESS_MS;
	return earliest;
};

const minuteAlreadyExpired = (minute: ExecutionMetricsMinute, nowMs: number): boolean => {
	const expires = bucketExpiresAtMs(minute.bucket_start);
	return expires !== undefined && expires <= nowMs;
};

const hasCoverageLoss = (coverage: FunctionMetricsCoverage): boolean =>
	Object.entries(coverage).some(
		([key, value]) => key !== 'covered_bucket_starts' && typeof value === 'number' && value > 0,
	);

const liveMinutesOf = (
	batch: ExecutionMetricsBatch,
	nowMs: number,
): { live: ExecutionMetricsMinute[]; droppedLate: number } => {
	const live: ExecutionMetricsMinute[] = [];

	let droppedLate = 0;
	for (const minute of batch.minutes) {
		if (minuteAlreadyExpired(minute, nowMs)) {
			droppedLate += minuteMarks(minute);
			continue;
		}
		live.push(minute);
	}

	return { live, droppedLate };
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
		dropped_late_completion: batch.coverage.dropped_late_completion + loss.dropped_late_completion,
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
		dropped_late_completion: 0,
	};

	for (const batch of batches) {
		const { live, droppedLate } = liveMinutesOf(batch, input.nowMs);

		const loss: CoverageLoss = {
			dropped_unexportable: extra.dropped_unexportable,
			dropped_queue_budget: extra.dropped_queue_budget,
			dropped_late_completion: extra.dropped_late_completion + droppedLate,
		};

		const lost = withLoss(batch, loss);

		const prepared =
			live.length === batch.minutes.length
				? lost
				: projectMinutes(batch, live, lost.coverage, batch.batch_id);

		extra = {
			dropped_unexportable: 0,
			dropped_queue_budget: 0,
			dropped_late_completion: 0,
		};

		if (prepared.minutes.length === 0 && !hasCoverageLoss(prepared.coverage)) continue;

		const fitted = await encodeFitting(prepared, input.nowMs, input.signal);

		extra = {
			dropped_unexportable: fitted.droppedUnexportable,
			dropped_queue_budget: 0,
			dropped_late_completion: 0,
		};

		uploads.push(...fitted.uploads);
	}

	return uploads;
};
