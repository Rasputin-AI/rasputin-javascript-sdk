import {
	durationHistogramBucket,
	type ExecutionMetricsBatch,
	FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT,
	FUNCTION_METRICS_MAX_ACTIVE_SERIES,
	FUNCTION_METRICS_MAX_BUFFERED_MS,
	FUNCTION_METRICS_MAX_EXECUTION_TYPES,
	FUNCTION_METRICS_MAX_MINUTE_ROWS,
	FUNCTION_METRICS_MAX_STATE_BYTES,
	FUNCTION_METRICS_MEASUREMENT_FORMAT,
	FUNCTION_METRICS_MINUTE_MS,
	FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT,
	type FunctionMetricsCoverage,
	isCanonicalFunctionMetricsExecutionKey,
	type RasputinEnvironment,
} from '@rasputin-ai/core';
import {
	type ExecutionMetricsMinuteTable,
	type ExecutionMetricsSeries,
	executionMetricsBatchesFromQueue,
	newExecutionMetricsBatchId,
	type QueuedExecutionMetricsMinute,
} from './execution-metrics-batches';

type ExecutionMetricsCollectorLimits = {
	maxActiveSeries: number;
	maxStateBytes: number;
	maxQueuedMinutes: number;
	maxExecutionTypes: number;
	maxMinuteRows: number;
};

export type ExecutionMetricsClock = {
	monotonicNs: () => bigint;
	wallTimeMs: () => number;
};

export type ExecutionMetricsCollectorOptions = {
	environment: RasputinEnvironment;
	release: string;
	producerId: string;
	clock?: ExecutionMetricsClock;
	batchId?: () => string;
	limits?: Partial<ExecutionMetricsCollectorLimits>;
	sampledMeasurementFormat?: boolean;
};

export type ExecutionMetricsState = {
	finished: boolean;
	started: boolean;
	startedMinute: number;
};

const SERIES_BYTES = 256;
const HISTOGRAM_BYTES = FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT * 4;
const MAX_ELAPSED_NS = BigInt(Number.MAX_SAFE_INTEGER);

const defaultLimits = (): ExecutionMetricsCollectorLimits => ({
	maxActiveSeries: FUNCTION_METRICS_MAX_ACTIVE_SERIES,
	maxStateBytes: FUNCTION_METRICS_MAX_STATE_BYTES,
	maxQueuedMinutes: FUNCTION_METRICS_MAX_BUFFERED_MS / FUNCTION_METRICS_MINUTE_MS,
	maxExecutionTypes: FUNCTION_METRICS_MAX_EXECUTION_TYPES,
	maxMinuteRows: FUNCTION_METRICS_MAX_MINUTE_ROWS,
});

const defaultClock = (): ExecutionMetricsClock => ({
	monotonicNs: () => process.hrtime.bigint(),
	wallTimeMs: () => Date.now(),
});

const emptyCoverage = (): FunctionMetricsCoverage => ({
	covered_bucket_starts: [],
	skipped_unresolved_execution_type: 0,
	dropped_active_series: 0,
	dropped_byte_budget: 0,
	dropped_queue_budget: 0,
	dropped_late_completion: 0,
	dropped_unexportable: 0,
});

const note = (
	coverage: FunctionMetricsCoverage,
	counter: Exclude<keyof FunctionMetricsCoverage, 'covered_bucket_starts'>,
	amount = 1,
) => {
	const next = coverage[counter] + amount;
	coverage[counter] = Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
};

const countSeries = (table: ExecutionMetricsMinuteTable): number => table.size;

const tableBytes = (table: ExecutionMetricsMinuteTable): number => {
	let bytes = 0;
	for (const series of table.values()) bytes += series.bytes;
	return bytes;
};

const discardedMarks = (table: ExecutionMetricsMinuteTable): number => {
	let marks = 0;
	for (const series of table.values()) {
		const next = marks + series.started + series.completed;
		marks = Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
	}
	return marks;
};

const seriesHasMarks = (series: ExecutionMetricsSeries): boolean =>
	series.started > 0 ||
	series.completed > 0 ||
	series.failed > 0 ||
	series.sampleCount > 0 ||
	series.invalidTiming > 0;

const copySeries = (series: ExecutionMetricsSeries): ExecutionMetricsSeries => ({
	...series,
	histogram: series.histogram.slice(),
});

const resetSeries = (series: ExecutionMetricsSeries) => {
	series.started = 0;
	series.completed = 0;
	series.failed = 0;
	series.sampleCount = 0;
	series.sampleSumUs = 0;
	series.sampleMinUs = null;
	series.sampleMaxUs = null;
	series.invalidTiming = 0;
	series.histogram.fill(0);
};

const snapshotAndReset = (table: ExecutionMetricsMinuteTable): ExecutionMetricsMinuteTable => {
	const snapshot: ExecutionMetricsMinuteTable = new Map();
	for (const [executionHandle, series] of table) {
		if (seriesHasMarks(series)) snapshot.set(executionHandle, copySeries(series));
		resetSeries(series);
	}
	return snapshot;
};

export type ExecutionMetricsCollector = {
	createState: () => ExecutionMetricsState;
	bindIdentity: (state: ExecutionMetricsState, key: string | undefined) => void;
	finishExecution: (
		state: ExecutionMetricsState,
		input: {
			key: string | undefined;
			failed: boolean;
			measure: boolean;
			startedNs?: bigint;
			endedNs?: bigint;
		},
	) => void;
	drain: (options?: { flushAll?: boolean }) => ExecutionMetricsBatch[];
	seal: () => void;
};

export const createExecutionMetricsCollector = (
	options: ExecutionMetricsCollectorOptions,
): ExecutionMetricsCollector => {
	const limits = { ...defaultLimits(), ...options.limits };
	const clock = options.clock ?? defaultClock();
	const batchId = options.batchId ?? newExecutionMetricsBatchId;
	const measurementFormat = options.sampledMeasurementFormat
		? FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT
		: FUNCTION_METRICS_MEASUREMENT_FORMAT;
	const coverage = emptyCoverage();
	const executionKeys: string[] = [];
	const executionHandleByKey = new Map<string, number>();
	const active = new Map<number, ExecutionMetricsMinuteTable>();
	const queue: QueuedExecutionMetricsMinute[] = [];
	let lastClosedMinute = Number.NEGATIVE_INFINITY;
	let lastSeenMinute = Number.NEGATIVE_INFINITY;

	let stateBytes = 0;
	let activeSeries = 0;
	let sealed = false;

	const reserve = (bytes: number): boolean => {
		if (stateBytes > limits.maxStateBytes - bytes) {
			note(coverage, 'dropped_byte_budget');
			return false;
		}

		stateBytes += bytes;
		return true;
	};

	const internExecutionKey = (key: string | undefined): number | undefined => {
		if (!key || !isCanonicalFunctionMetricsExecutionKey(key)) return undefined;
		const existing = executionHandleByKey.get(key);
		if (existing !== undefined) return existing;
		if (executionKeys.length >= limits.maxExecutionTypes) {
			note(coverage, 'dropped_unexportable');
			return undefined;
		}
		if (!reserve(key.length)) return undefined;

		const handle = executionKeys.length;
		executionKeys.push(key);
		executionHandleByKey.set(key, handle);
		return handle;
	};

	const newSeries = (): ExecutionMetricsSeries => ({
		started: 0,
		completed: 0,
		failed: 0,
		sampleCount: 0,
		sampleSumUs: 0,
		sampleMinUs: null,
		sampleMaxUs: null,
		invalidTiming: 0,
		histogram: new Uint32Array(FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT),
		bytes: SERIES_BYTES + HISTOGRAM_BYTES,
	});

	const ensureSeries = (
		minute: number,
		executionHandle: number,
	): ExecutionMetricsSeries | undefined => {
		let byExecution = active.get(minute);
		if (!byExecution) {
			byExecution = new Map();
			active.set(minute, byExecution);
		}

		const existing = byExecution.get(executionHandle);
		if (existing) return existing;
		if (activeSeries >= limits.maxActiveSeries) {
			note(coverage, 'dropped_active_series');
			return undefined;
		}
		if (!reserve(SERIES_BYTES + HISTOGRAM_BYTES)) return undefined;

		const series = newSeries();
		byExecution.set(executionHandle, series);
		activeSeries += 1;
		return series;
	};

	const appendQueue = (entry: QueuedExecutionMetricsMinute) => {
		if (discardedMarks(entry.series) === 0) {
			stateBytes -= entry.bytes;
			if (stateBytes < 0) stateBytes = 0;
			return;
		}
		queue.push(entry);
		queue.sort((left, right) => left.minute - right.minute);

		while (queue.length > limits.maxQueuedMinutes) {
			const dropped = queue.shift();
			if (!dropped) break;
			stateBytes -= dropped.bytes;
			if (stateBytes < 0) stateBytes = 0;
			note(coverage, 'dropped_queue_budget', discardedMarks(dropped.series));
		}
	};

	const markedSeries = (table: ExecutionMetricsMinuteTable): ExecutionMetricsMinuteTable => {
		const marked: ExecutionMetricsMinuteTable = new Map();
		for (const [executionHandle, series] of table) {
			if (seriesHasMarks(series)) marked.set(executionHandle, series);
		}
		return marked;
	};

	const closeMinute = (minute: number, table: ExecutionMetricsMinuteTable) => {
		active.delete(minute);
		activeSeries -= countSeries(table);
		if (minute > lastClosedMinute) lastClosedMinute = minute;
		const marked = markedSeries(table);
		const markedBytes = tableBytes(marked);
		stateBytes -= tableBytes(table) - markedBytes;
		if (stateBytes < 0) stateBytes = 0;
		appendQueue({ minute, series: marked, bytes: markedBytes });
	};

	const rotate = (currentMinute: number) => {
		for (const minute of [...active.keys()]) {
			if (minute >= currentMinute) continue;
			const table = active.get(minute);
			if (table) closeMinute(minute, table);
		}
		const closedThrough = currentMinute - 1;
		if (closedThrough > lastClosedMinute) lastClosedMinute = closedThrough;
	};

	const rotateIfNeeded = (minute: number) => {
		if (minute === lastSeenMinute) return;
		lastSeenMinute = minute;
		rotate(minute);
	};

	const snapshotActive = () => {
		for (const [minute, table] of active) {
			appendQueue({ minute, series: snapshotAndReset(table), bytes: 0 });
		}
	};

	const moveAllActive = () => {
		for (const minute of [...active.keys()]) {
			const table = active.get(minute);
			if (table) closeMinute(minute, table);
		}
	};

	const currentMinute = (allowClosed: boolean): number | undefined => {
		if (sealed) {
			note(coverage, 'dropped_unexportable');
			return undefined;
		}
		const minute = Math.floor(clock.wallTimeMs() / FUNCTION_METRICS_MINUTE_MS);
		rotateIfNeeded(minute);
		if (minute <= lastClosedMinute && (!allowClosed || !active.has(minute))) {
			note(coverage, 'dropped_late_completion');
			return undefined;
		}
		return minute;
	};

	const bumpStarted = (series: ExecutionMetricsSeries): boolean => {
		const started = series.started + 1;
		if (!Number.isSafeInteger(started)) {
			note(coverage, 'dropped_unexportable');
			return false;
		}
		series.started = started;
		return true;
	};

	const incrementStarted = (minute: number, handle: number): boolean => {
		if (sealed) {
			note(coverage, 'dropped_unexportable');
			return false;
		}
		const current = Math.floor(clock.wallTimeMs() / FUNCTION_METRICS_MINUTE_MS);
		rotateIfNeeded(current);
		if (minute > current) {
			note(coverage, 'dropped_late_completion');
			return false;
		}

		if (minute === current || active.has(minute)) {
			const series = ensureSeries(minute, handle);
			if (!series) return false;
			return bumpStarted(series);
		}

		for (const entry of queue) {
			if (entry.minute !== minute) continue;
			let series = entry.series.get(handle);
			if (!series) {
				if (!reserve(SERIES_BYTES + HISTOGRAM_BYTES)) return false;
				series = newSeries();
				entry.series.set(handle, series);
				entry.bytes += series.bytes;
			}
			return bumpStarted(series);
		}

		if (!reserve(SERIES_BYTES + HISTOGRAM_BYTES)) return false;

		const series = newSeries();
		if (!bumpStarted(series)) {
			stateBytes -= series.bytes;
			if (stateBytes < 0) stateBytes = 0;
			return false;
		}

		appendQueue({ minute, series: new Map([[handle, series]]), bytes: series.bytes });
		return true;
	};

	const rememberStart = (state: ExecutionMetricsState, key: string | undefined) => {
		if (state.started) return;
		if (!key || !isCanonicalFunctionMetricsExecutionKey(key)) return;
		const handle = internExecutionKey(key);
		if (handle === undefined) return;
		if (incrementStarted(state.startedMinute, handle)) state.started = true;
	};

	const bindIdentity: ExecutionMetricsCollector['bindIdentity'] = (state, key) => {
		if (state.finished || state.started) return;
		rememberStart(state, key);
	};

	const rememberSample = (
		series: ExecutionMetricsSeries,
		durationUs: number,
		bucket: number,
	): boolean => {
		const sampleCount = series.sampleCount + 1;
		const sampleSumUs = series.sampleSumUs + durationUs;
		const previous = series.histogram[bucket];
		if (previous === undefined) return false;
		const cell = previous + 1;
		const sumFits =
			Number.isFinite(sampleSumUs) && sampleSumUs >= 0 && sampleSumUs <= Number.MAX_SAFE_INTEGER;

		if (!Number.isSafeInteger(sampleCount) || !Number.isSafeInteger(cell) || !sumFits) return false;

		series.histogram[bucket] = cell;
		series.sampleCount = sampleCount;
		series.sampleSumUs = sampleSumUs;
		series.sampleMinUs =
			series.sampleMinUs === null ? durationUs : Math.min(series.sampleMinUs, durationUs);
		series.sampleMaxUs =
			series.sampleMaxUs === null ? durationUs : Math.max(series.sampleMaxUs, durationUs);
		return true;
	};

	const finishExecution: ExecutionMetricsCollector['finishExecution'] = (state, input) => {
		if (state.finished) return;
		state.finished = true;

		if (!input.key || !isCanonicalFunctionMetricsExecutionKey(input.key)) {
			note(coverage, 'skipped_unresolved_execution_type');
			return;
		}
		const handle = internExecutionKey(input.key);
		if (handle === undefined) return;
		rememberStart(state, input.key);

		const minute = currentMinute(false);
		if (minute === undefined) return;
		const series = ensureSeries(minute, handle);
		if (!series) return;

		const completed = series.completed + 1;
		const failed = series.failed + (input.failed ? 1 : 0);
		if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(failed)) {
			note(coverage, 'dropped_unexportable');
			return;
		}

		if (input.measure) {
			if (input.startedNs === undefined || input.endedNs === undefined) {
				const invalidTiming = series.invalidTiming + 1;
				if (!Number.isSafeInteger(invalidTiming)) {
					note(coverage, 'dropped_unexportable');
					return;
				}
				series.invalidTiming = invalidTiming;
			} else {
				const elapsed = input.endedNs - input.startedNs;
				const durationUs = Number(elapsed) / 1_000;
				const placed = durationHistogramBucket(durationUs);
				const elapsedFits = elapsed >= 0n && elapsed <= MAX_ELAPSED_NS;
				const sampled =
					elapsedFits && placed !== undefined && rememberSample(series, durationUs, placed);
				if (!sampled) {
					const invalidTiming = series.invalidTiming + 1;
					if (!Number.isSafeInteger(invalidTiming)) {
						note(coverage, 'dropped_unexportable');
						return;
					}
					series.invalidTiming = invalidTiming;
				}
			}
		}

		series.completed = completed;
		series.failed = failed;
	};

	const drain: ExecutionMetricsCollector['drain'] = (drainOptions) => {
		if (!sealed) {
			rotateIfNeeded(Math.floor(clock.wallTimeMs() / FUNCTION_METRICS_MINUTE_MS));
			if (drainOptions?.flushAll) snapshotActive();
		}

		const batches = executionMetricsBatchesFromQueue({
			environment: options.environment,
			release: options.release,
			producerId: options.producerId,
			batchId,
			maxExecutionTypes: limits.maxExecutionTypes,
			maxMinuteRows: limits.maxMinuteRows,
			executionKeys,
			queued: queue,
			coverage: { ...coverage, covered_bucket_starts: [] },
			measurementFormat,
		});

		if (batches.length === 0) return [];

		for (const queued of queue) stateBytes -= queued.bytes;
		if (stateBytes < 0) stateBytes = 0;
		queue.length = 0;
		coverage.skipped_unresolved_execution_type = 0;
		coverage.dropped_active_series = 0;
		coverage.dropped_byte_budget = 0;
		coverage.dropped_queue_budget = 0;
		coverage.dropped_late_completion = 0;
		coverage.dropped_unexportable = 0;
		return batches;
	};

	return {
		createState: () => ({
			finished: false,
			started: false,
			startedMinute: Math.floor(clock.wallTimeMs() / FUNCTION_METRICS_MINUTE_MS),
		}),
		bindIdentity,
		finishExecution,
		drain,
		seal: () => {
			if (sealed) return;
			sealed = true;
			moveAllActive();
		},
	};
};
