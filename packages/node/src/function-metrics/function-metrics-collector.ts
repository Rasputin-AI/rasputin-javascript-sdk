import {
	durationHistogramBucket,
	FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT,
	FUNCTION_METRICS_MAX_ACTIVE_SERIES,
	FUNCTION_METRICS_MAX_BUFFERED_MS,
	FUNCTION_METRICS_MAX_EXECUTION_TYPES,
	FUNCTION_METRICS_MAX_FUNCTIONS,
	FUNCTION_METRICS_MAX_MINUTE_ROWS,
	FUNCTION_METRICS_MAX_STATE_BYTES,
	FUNCTION_METRICS_MEASUREMENT_FORMAT,
	FUNCTION_METRICS_MINUTE_MS,
	FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT,
	type FunctionMetricsBatch,
	type FunctionMetricsCoverage,
	type FunctionMetricsDeclaration,
	functionIdentityKey,
	isCanonicalFunctionMetricsExecutionKey,
	type RasputinEnvironment,
} from '@rasputin-ai/core';
import {
	type FunctionMetricsMinuteTable,
	type FunctionMetricsSeries,
	functionMetricsBatchesFromQueue,
	newFunctionMetricsBatchId,
	type QueuedFunctionMetricsMinute,
} from './function-metrics-batches';

type FunctionMetricsCollectorLimits = {
	maxActiveSeries: number;
	maxStateBytes: number;
	maxQueuedMinutes: number;
	maxFunctions: number;
	maxExecutionTypes: number;
	maxMinuteRows: number;
};

export type FunctionMetricsClock = {
	monotonicNs: () => bigint;
	wallTimeMs: () => number;
};

export type FunctionMetricsCollectorOptions = {
	environment: RasputinEnvironment;
	release: string;
	producerId: string;
	clock?: FunctionMetricsClock;
	batchId?: () => string;
	limits?: Partial<FunctionMetricsCollectorLimits>;
	sampledMeasurementFormat?: boolean;
};

export type FunctionMetricsCallStart = {
	measure: boolean;
	startedNs?: bigint;
};

export type FunctionMetricsCallTiming = {
	startedNs?: bigint;
	endedNs?: bigint;
};

type FunctionMetricsCall = {
	settled: boolean;
	functionHandle: number;
	executionHandle: number;
	startedNs?: bigint;
	measure: boolean;
};

const SERIES_BYTES = 256;
const HISTOGRAM_BYTES = FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT * 4;
const DECLARATION_BYTES = 1024;
const MAX_ELAPSED_NS = BigInt(Number.MAX_SAFE_INTEGER);

const defaultLimits = (): FunctionMetricsCollectorLimits => ({
	maxActiveSeries: FUNCTION_METRICS_MAX_ACTIVE_SERIES,
	maxStateBytes: FUNCTION_METRICS_MAX_STATE_BYTES,
	maxQueuedMinutes: FUNCTION_METRICS_MAX_BUFFERED_MS / FUNCTION_METRICS_MINUTE_MS,
	maxFunctions: FUNCTION_METRICS_MAX_FUNCTIONS,
	maxExecutionTypes: FUNCTION_METRICS_MAX_EXECUTION_TYPES,
	maxMinuteRows: FUNCTION_METRICS_MAX_MINUTE_ROWS,
});

const defaultClock = (): FunctionMetricsClock => ({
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

const countSeries = (table: FunctionMetricsMinuteTable): number => {
	let count = 0;
	for (const byExecution of table.values()) count += byExecution.size;
	return count;
};

const tableBytes = (table: FunctionMetricsMinuteTable): number => {
	let bytes = 0;
	for (const byExecution of table.values()) {
		for (const series of byExecution.values()) bytes += series.bytes;
	}
	return bytes;
};

const discardedMarks = (table: FunctionMetricsMinuteTable): number => {
	let marks = 0;
	for (const byExecution of table.values()) {
		for (const series of byExecution.values()) {
			const next = marks + series.started + series.completed;
			marks = Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
		}
	}
	return marks;
};

const seriesHasMarks = (series: FunctionMetricsSeries): boolean =>
	series.started > 0 ||
	series.completed > 0 ||
	series.failed > 0 ||
	series.sampleCount > 0 ||
	series.invalidTiming > 0;

const copySeries = (series: FunctionMetricsSeries): FunctionMetricsSeries => ({
	...series,
	histogram: series.histogram.slice(),
});

const resetSeries = (series: FunctionMetricsSeries) => {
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

const snapshotAndReset = (table: FunctionMetricsMinuteTable): FunctionMetricsMinuteTable => {
	const snapshot: FunctionMetricsMinuteTable = new Map();
	for (const [functionHandle, byExecution] of table) {
		const copied = new Map<number, FunctionMetricsSeries>();
		for (const [executionHandle, series] of byExecution) {
			if (seriesHasMarks(series)) copied.set(executionHandle, copySeries(series));
			resetSeries(series);
		}
		if (copied.size > 0) snapshot.set(functionHandle, copied);
	}
	return snapshot;
};

const declarationAccepted = (declaration: FunctionMetricsDeclaration): boolean => {
	if (declaration.identity_kind !== declaration.descriptor.identity_kind) return false;
	if (declaration.logical_key !== functionIdentityKey(declaration.descriptor)) return false;
	if (declaration.descriptor.identity_kind === 'release_scoped') {
		return declaration.descriptor.declaration_id === declaration.runtime_id;
	}
	return true;
};

export type FunctionMetricsCollector = {
	internDeclaration: (declaration: FunctionMetricsDeclaration | undefined) => number | undefined;
	internExecutionKey: (key: string | undefined) => number | undefined;
	startCall: (
		functionHandle: number,
		executionHandle: number | undefined,
		options?: { startedNs?: bigint; measure?: boolean },
	) => FunctionMetricsCallStart | undefined;
	finishCall: (
		functionHandle: number,
		executionHandle: number,
		failed: boolean,
		timing?: FunctionMetricsCallTiming,
	) => void;
	beginCall: (input: {
		declaration: FunctionMetricsDeclaration | undefined;
		executionKey: string | undefined;
		measure?: boolean;
		startedNs?: bigint;
	}) => FunctionMetricsCall | undefined;
	completeCall: (call: FunctionMetricsCall | undefined, failed: boolean) => void;
	drain: (options?: { flushAll?: boolean }) => FunctionMetricsBatch[];
	seal: () => void;
};

export const createFunctionMetricsCollector = (
	options: FunctionMetricsCollectorOptions,
): FunctionMetricsCollector => {
	const limits = { ...defaultLimits(), ...options.limits };
	const clock = options.clock ?? defaultClock();
	const batchId = options.batchId ?? newFunctionMetricsBatchId;
	const measurementFormat = options.sampledMeasurementFormat
		? FUNCTION_METRICS_SAMPLED_MEASUREMENT_FORMAT
		: FUNCTION_METRICS_MEASUREMENT_FORMAT;
	const coverage = emptyCoverage();
	const functions: FunctionMetricsDeclaration[] = [];
	const functionHandleByRuntimeId = new Map<string, number>();
	const executionKeys: string[] = [];
	const executionHandleByKey = new Map<string, number>();
	const active = new Map<number, FunctionMetricsMinuteTable>();
	const queue: QueuedFunctionMetricsMinute[] = [];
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

	const internDeclaration: FunctionMetricsCollector['internDeclaration'] = (declaration) => {
		if (!declaration) {
			note(coverage, 'dropped_unexportable');
			return undefined;
		}
		const existing = functionHandleByRuntimeId.get(declaration.runtime_id);
		if (existing !== undefined) return existing;
		if (!declarationAccepted(declaration)) {
			note(coverage, 'dropped_unexportable');
			return undefined;
		}
		if (functions.length >= limits.maxFunctions) {
			note(coverage, 'dropped_unexportable');
			return undefined;
		}
		if (!reserve(DECLARATION_BYTES + declaration.runtime_id.length)) return undefined;

		const handle = functions.length;
		functions.push(declaration);
		functionHandleByRuntimeId.set(declaration.runtime_id, handle);
		return handle;
	};

	const internExecutionKey: FunctionMetricsCollector['internExecutionKey'] = (key) => {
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

	const ensureSeries = (
		minute: number,
		functionHandle: number,
		executionHandle: number,
	): FunctionMetricsSeries | undefined => {
		let byFunction = active.get(minute);
		if (!byFunction) {
			byFunction = new Map();
			active.set(minute, byFunction);
		}

		let byExecution = byFunction.get(functionHandle);
		if (!byExecution) {
			byExecution = new Map();
			byFunction.set(functionHandle, byExecution);
		}

		const existing = byExecution.get(executionHandle);
		if (existing) return existing;
		if (activeSeries >= limits.maxActiveSeries) {
			note(coverage, 'dropped_active_series');
			return undefined;
		}
		if (!reserve(SERIES_BYTES + HISTOGRAM_BYTES)) return undefined;

		const series: FunctionMetricsSeries = {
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
		};
		byExecution.set(executionHandle, series);
		activeSeries += 1;
		return series;
	};

	const appendQueue = (entry: QueuedFunctionMetricsMinute) => {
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

	const markedSeries = (table: FunctionMetricsMinuteTable): FunctionMetricsMinuteTable => {
		const marked: FunctionMetricsMinuteTable = new Map();

		for (const [functionHandle, byExecution] of table) {
			const copied = new Map<number, FunctionMetricsSeries>();
			for (const [executionHandle, series] of byExecution) {
				if (seriesHasMarks(series)) copied.set(executionHandle, series);
			}
			if (copied.size > 0) marked.set(functionHandle, copied);
		}

		return marked;
	};

	const closeMinute = (minute: number, table: FunctionMetricsMinuteTable) => {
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

	const rememberSample = (
		series: FunctionMetricsSeries,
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

	const rememberOutcome = (series: FunctionMetricsSeries, failed: boolean): boolean => {
		const completed = series.completed + 1;
		const failures = series.failed + (failed ? 1 : 0);
		if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(failures)) return false;
		series.completed = completed;
		series.failed = failures;
		return true;
	};

	const rememberInvalidTiming = (series: FunctionMetricsSeries, failed: boolean): boolean => {
		const completed = series.completed + 1;
		const failures = series.failed + (failed ? 1 : 0);
		const invalidTiming = series.invalidTiming + 1;
		if (
			!Number.isSafeInteger(completed) ||
			!Number.isSafeInteger(failures) ||
			!Number.isSafeInteger(invalidTiming)
		) {
			return false;
		}
		series.completed = completed;
		series.failed = failures;
		series.invalidTiming = invalidTiming;
		return true;
	};

	const rememberCompletion = (
		series: FunctionMetricsSeries,
		startedNs: bigint,
		failed: boolean,
		endedNs: bigint,
	): boolean => {
		const completed = series.completed + 1;
		const failures = series.failed + (failed ? 1 : 0);
		if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(failures)) return false;

		const elapsed = endedNs - startedNs;
		const durationUs = Number(elapsed) / 1_000;
		const placed = durationHistogramBucket(durationUs);
		const elapsedFits = elapsed >= 0n && elapsed <= MAX_ELAPSED_NS;
		const sampled =
			elapsedFits && placed !== undefined && rememberSample(series, durationUs, placed);

		if (!sampled) {
			const invalidTiming = series.invalidTiming + 1;
			if (!Number.isSafeInteger(invalidTiming)) return false;
			series.invalidTiming = invalidTiming;
		}

		series.completed = completed;
		series.failed = failures;
		return true;
	};

	const startCall: FunctionMetricsCollector['startCall'] = (
		functionHandle,
		executionHandle,
		callOptions,
	) => {
		if (sealed) {
			note(coverage, 'dropped_unexportable');
			return undefined;
		}
		if (executionHandle === undefined) {
			note(coverage, 'skipped_unresolved_execution_type');
			return undefined;
		}

		const minute = Math.floor(clock.wallTimeMs() / FUNCTION_METRICS_MINUTE_MS);
		rotateIfNeeded(minute);
		if (minute <= lastClosedMinute) {
			note(coverage, 'dropped_late_completion');
			return undefined;
		}

		const series = ensureSeries(minute, functionHandle, executionHandle);
		if (!series) return undefined;

		const started = series.started + 1;
		if (!Number.isSafeInteger(started)) {
			note(coverage, 'dropped_unexportable');
			return undefined;
		}

		series.started = started;

		const measure = callOptions?.measure !== false;
		if (!measure) return { measure: false };
		if (callOptions && 'startedNs' in callOptions) {
			return { measure: true, startedNs: callOptions.startedNs };
		}
		try {
			return { measure: true, startedNs: clock.monotonicNs() };
		} catch {
			return { measure: true };
		}
	};

	const finishCall: FunctionMetricsCollector['finishCall'] = (
		functionHandle,
		executionHandle,
		failed,
		timing,
	) => {
		if (sealed) {
			note(coverage, 'dropped_late_completion');
			return;
		}

		const minute = Math.floor(clock.wallTimeMs() / FUNCTION_METRICS_MINUTE_MS);
		rotateIfNeeded(minute);
		if (minute <= lastClosedMinute && !active.has(minute)) {
			note(coverage, 'dropped_late_completion');
			return;
		}

		const series = ensureSeries(minute, functionHandle, executionHandle);
		if (!series) return;

		const remembered =
			timing === undefined
				? rememberOutcome(series, failed)
				: timing.startedNs !== undefined && timing.endedNs !== undefined
					? rememberCompletion(series, timing.startedNs, failed, timing.endedNs)
					: rememberInvalidTiming(series, failed);
		if (!remembered) note(coverage, 'dropped_unexportable');
	};

	const beginCall: FunctionMetricsCollector['beginCall'] = (input) => {
		const functionHandle = internDeclaration(input.declaration);
		if (functionHandle === undefined) return undefined;
		if (!input.executionKey || !isCanonicalFunctionMetricsExecutionKey(input.executionKey)) {
			startCall(functionHandle, undefined);
			return undefined;
		}
		const executionHandle = internExecutionKey(input.executionKey);
		if (executionHandle === undefined) return undefined;
		const started = startCall(functionHandle, executionHandle, {
			measure: input.measure,
			...('startedNs' in input ? { startedNs: input.startedNs } : {}),
		});
		if (!started) return undefined;
		return {
			settled: false,
			functionHandle,
			executionHandle,
			startedNs: started.startedNs,
			measure: started.measure,
		};
	};

	const completeCall: FunctionMetricsCollector['completeCall'] = (call, failed) => {
		if (!call || call.settled) return;
		call.settled = true;
		if (!call.measure) {
			finishCall(call.functionHandle, call.executionHandle, failed);
			return;
		}
		let endedNs: bigint | undefined;
		try {
			endedNs = clock.monotonicNs();
		} catch {
			endedNs = undefined;
		}
		finishCall(call.functionHandle, call.executionHandle, failed, {
			startedNs: call.startedNs,
			endedNs,
		});
	};

	const drain: FunctionMetricsCollector['drain'] = (drainOptions) => {
		if (!sealed) {
			rotateIfNeeded(Math.floor(clock.wallTimeMs() / FUNCTION_METRICS_MINUTE_MS));
			if (drainOptions?.flushAll) snapshotActive();
		}

		const batches = functionMetricsBatchesFromQueue({
			environment: options.environment,
			release: options.release,
			producerId: options.producerId,
			batchId,
			maxFunctions: limits.maxFunctions,
			maxExecutionTypes: limits.maxExecutionTypes,
			maxMinuteRows: limits.maxMinuteRows,
			functions,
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
		internDeclaration,
		internExecutionKey,
		startCall,
		finishCall,
		beginCall,
		completeCall,
		drain,
		seal: () => {
			if (sealed) return;
			sealed = true;
			moveAllActive();
		},
	};
};
