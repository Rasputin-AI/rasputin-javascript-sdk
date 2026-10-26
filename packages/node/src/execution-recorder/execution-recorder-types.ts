/**
 * Public recorder contracts shared by runtime integrations and consumers. Keeping the execution and
 * event model explicit allows the same bounded state to represent HTTP requests, jobs, scheduled
 * work, and future serverless invocations without coupling the recorder to one framework lifecycle.
 */
import type {
	ErrorObservation,
	RuntimeExecutionEvent,
	RuntimeExecutionKind,
	RuntimeExecutionMetadata,
	RuntimeExecutionState,
	RuntimeFunctionDefinition,
	SourcePosition,
} from '@rasputin-ai/core';
import type { EncodedFunctionPlan } from '@rasputin-ai/recorder';
import type { PreparedFunctionPlan } from './function-plan';

/** A file glob (`src/logger/**`) or a regular expression matched against a function id. */
export type ExecutionSourceExclusion = string | RegExp;

/**
 * Limits for the runtime recorder. Defaults work for most apps.
 * Extra `redactKeys` are copied at init and applied by ingest, not during capture.
 */
export type ExecutionRecorderOptions = {
	/** Turn runtime recording off. RasputinInit leaves this on unless you set `false`. */
	enabled?: boolean;
	adaptive?: {
		/**
		 * Record calls and timings without values until a qualifying error
		 * activates full capture for matching executions. Default: false,
		 * which captures arguments and returns from the start.
		 */
		enabled?: boolean;
		/**
		 * How long matching executions keep capturing values after the first
		 * qualifying error. Default: 24 hours. Clamped to 1 second–7 days.
		 */
		fullCaptureDurationMs?: number;
		/**
		 * Inactive adaptive only. Default false: every eligible invocation is
		 * timed. True turns on progressive duration sampling per function,
		 * direct caller, and execution type, with counters reset each hour.
		 * Invalid values are treated as false. Full capture and selected
		 * sessions or activations ignore this and stay fully timed. Sampling
		 * never drops calls, exceptions, or retained history.
		 */
		dynamicDurationSampling?: boolean;
	};
	/** How many call events one request or job may keep. Older events are dropped first. Default: 1500. */
	maxEventsPerExecution?: number;
	/**
	 * How many successful calls of the same function (under the same parent) to keep in full.
	 * Further successes are counted in a summary instead of storing every argument list. Default: 1.
	 */
	maxCapturedCallsPerFunction?: number;
	/**
	 * Memory the recorder may use across all in-flight requests, in bytes. Default: 64 MiB.
	 * This bounds live recorder snapshots only — the transport queue, source-map cache, and
	 * process handlers are capped separately. Under pressure the recorder drops values first,
	 * then call details. It never blocks your app to keep recording.
	 */
	maxActiveMemoryBytes?: number;
	/**
	 * Files or functions to skip. String globs match source paths (`src/logger/**`); regular
	 * expressions match the full function id. Skipping a function also skips everything it calls.
	 */
	excludeSources?: ExecutionSourceExclusion[];
	/**
	 * Extra object keys to redact at ingest (case- and separator-insensitive),
	 * on top of built-in credential names. Copied once at init onto each ingest batch.
	 */
	redactKeys?: string[];
	/** How deep nested objects and arrays are walked. Default: 3. */
	maxDepth?: number;
	/** How many keys to keep from one object. Default: 30. */
	maxObjectKeys?: number;
	/** How many items to keep from one array, map, or set. Default: 20. */
	maxArrayElements?: number;
	/** How many characters to keep from one string. Default: 500. */
	maxStringLength?: number;
	/** Maximum size of one captured value after serialization. Default: 16 KiB. */
	maxSerializedValueBytes?: number;
	/**
	 * How long a recording may hold process-wide memory budget, in milliseconds.
	 * Covers unfinished work and finished work that still has in-flight instrumented
	 * calls (SSE, WebSockets, abandoned promises). After this age the recording is
	 * marked partial and releases its memory budget so later requests can record.
	 * Default: 60s.
	 */
	maxExecutionHoldMs?: number;
	/**
	 * How many finished error recordings to keep for later observation lookups.
	 * Older finished recordings are evicted and report `unavailable` /
	 * `retained_state_evicted`. Default: 32.
	 */
	maxRetainedErrorRecordings?: number;
	sessions?: boolean;
};

/** Labels you pass to `execution.createScope()`: kind of work, optional name, HTTP details. */
export type ExecutionMetadata = RuntimeExecutionMetadata;
/** `http` for a request, `job` for a background task, and so on. */
export type ExecutionKind = RuntimeExecutionKind;
export type ExecutionEvent = RuntimeExecutionEvent;
/**
 * Snapshot of the request or job that failed: which functions ran, with what
 * arguments and return values. Attached to the error automatically.
 * Version 4 may omit timings for inactive-adaptive calls that were not sampled.
 */
export type ExecutionState = RuntimeExecutionState;

/** Name and optional source location used when you wrap a function with `execution.trace()`. */
export type ExecutionFunctionDescriptor = {
	name: string;
	source?: SourcePosition;
};

/** Process-local counters from `getStats()`. Totals reset when the process restarts. */
export type ExecutionRecorderStats = {
	/** Function wrappers that ran while a request or job was being recorded. */
	functionCallsObserved: number;
	/** Of those, how many got a full enter and exit (or throw) stored. */
	functionCallsCaptured: number;
	/** Wrappers skipped because of `excludeSources` or a skipped parent. */
	functionCallsExcluded: number;
	/** Values the serializer actually walked. */
	serializedValues: number;
	/** Nested fields visited while building those snapshots. */
	serializedValueNodes: number;
	/** Bytes produced by that serialization, after size limits. */
	serializedValueBytes: number;
	/** Errors that received a runtime snapshot. */
	errorSnapshots: number;
	/** Requests or jobs that finished without an error, so their recordings were thrown away. */
	successfulExecutionsDiscarded: number;
	/** Times an execution hit `maxEventsPerExecution` and dropped older events. */
	truncatedEvents: number;
	/** Successful repeats that were counted in a summary instead of stored in full. */
	repeatedCallsSuppressed: number;
	/** Recordings open right now (in-flight requests or jobs). */
	activeExecutions: number;
	/** Highest `activeExecutions` seen in this process. */
	peakActiveExecutions: number;
	/** Estimated recorder memory in use right now, in bytes. */
	activeEstimatedBytes: number;
	/** Highest `activeEstimatedBytes` seen in this process. */
	peakActiveEstimatedBytes: number;
	/** Executions that ran while the process-wide memory budget was exhausted. */
	memoryPressureExecutions: number;
	/** Times capture was stepped down (values first, then events) to stay under that budget. */
	memoryPressureDegradations: number;
	/** Argument or return values dropped because of the memory budget. */
	valuesDroppedByMemoryBudget: number;
	/** Call events dropped because of the memory budget. */
	eventsDroppedByMemoryBudget: number;
	/** Error snapshots that were incomplete after memory pressure. */
	partialErrorSnapshots: number;
	/** Executions that contributed to `totalInlineWallTimeMs`. */
	measuredExecutions: number;
	/** Time spent inside recorder code across those executions, in milliseconds. */
	totalInlineWallTimeMs: number;
	/** Slowest single execution's recorder time, in milliseconds. */
	maxInlineWallTimeMs: number;
	/** Times a finished recording reused a pooled journal instead of allocating. */
	journalPoolHits: number;
	/** Times a new journal had to be allocated. */
	journalPoolMisses: number;
	/** Journals currently sitting in the reuse pool. */
	journalPoolSize: number;
	/** Combined capacity of pooled journals, in events. */
	journalAllocatedCapacity: number;
	/** Time spent in async-local storage enter/exit, in nanoseconds. Omitted unless timing is on. */
	phaseAlsNs?: number;
	/** Time spent turning a journal into the public snapshot, in nanoseconds. Omitted unless timing is on. */
	phaseMaterializeNs?: number;
	/**
	 * Times the ambient async store was not the one Rasputin expected.
	 * The affected execution's call tree is dropped so a wrong parent is never published.
	 */
	attributionDegradations: number;
	/** Adaptive executions that started without argument/return capture. */
	adaptiveLightExecutions: number;
	/** Adaptive executions that started with argument/return capture. */
	adaptiveFullExecutions: number;
	/** Qualifying failures that opened a local full-capture window. */
	adaptiveActivations: number;
	/** Failed activation notifications to the server. */
	adaptiveNotifyFailures: number;
	/** Failed background policy refreshes. */
	adaptiveRefreshFailures: number;
	/**
	 * Why the most recent adaptive coordination request failed, without URLs
	 * or error text. `null` if nothing has failed yet.
	 */
	lastAdaptiveFailureKind:
		| 'aborted'
		| 'network_error'
		| 'rate_limited'
		| 'server_error'
		| 'non_retryable_http'
		| null;
};

/** One in-flight recording. Created by `execution.createScope()`. */
export type ExecutionScope = {
	/** Run `callback` under this recording's async context and return exactly what it returned. */
	run: <T>(callback: () => T) => T;
	/**
	 * Observe this failure as belonging to this execution. Ownership is fixed
	 * here; later capture only materializes this handle.
	 */
	observeError: (error: unknown) => ErrorObservation;
	/** Mark the recording finished. The caller owns async completion. */
	finish: (metadata?: Partial<ExecutionMetadata>) => void;
};

export type ExecutionRuntimeScope = ExecutionScope & {
	getErrorState: (observation: ErrorObservation) => ExecutionState | undefined;
	/** Framework integrations only. Completes labels such as HTTP route. */
	mergeMetadata: (metadata: Partial<ExecutionMetadata>) => void;
};

export type PreparedCallHandle = {
	leave: (value?: unknown) => unknown;
	fail: (error: unknown, liveArgs?: ArrayLike<unknown>) => void;
	end: () => void;
	/**
	 * Run `callback` inside this call's async store. Used by instrumented async
	 * functions so awaits inherit parentage from the engine instead of source rewrites.
	 * Rasputin failures cannot skip, double-run, or replace the callback's result.
	 */
	run: <T>(callback: () => T) => T;
	/** Restore the caller async store before an `await` yields. */
	suspend: (value?: unknown) => unknown;
	/** Re-enter this call's async store after an `await` settles, including rejected awaits. */
	resume: (value?: unknown) => unknown;
};

export type RasputinExecution = {
	/** Start a recording you will drive yourself with `run` / `observeError` / `finish`. */
	createScope: (metadata: ExecutionMetadata) => ExecutionScope;
	/**
	 * Wrap a function yourself when automatic instrumentation is not available.
	 * Preserves the call receiver (`this`), `.call` / `.apply` / `.bind`, and
	 * the original return or thrown value. Not a constructor: `new tracedFn()`
	 * is rejected so `new.target` is not silently wrong.
	 */
	trace: <TThis, TArgs extends unknown[], TResult>(
		definition: string | ExecutionFunctionDescriptor,
		fn: (this: TThis, ...args: TArgs) => TResult,
	) => (this: TThis, ...args: TArgs) => TResult;
	/** Process-local recorder counters. See `ExecutionRecorderStats`. */
	getStats: () => ExecutionRecorderStats;
};

export type ExecutionRuntime = {
	createScope: (metadata: ExecutionMetadata) => ExecutionRuntimeScope;
	trace: RasputinExecution['trace'];
	getStats: RasputinExecution['getStats'];
	getErrorState: (observation: ErrorObservation) => ExecutionState | undefined;
	runFunction: <T>(
		definition: RuntimeFunctionDefinition | string,
		args: ArrayLike<unknown>,
		callback: () => T,
	) => T;
	runFunctionPlans: <T>(
		plans: readonly EncodedFunctionPlan[],
		planIndex: number,
		args: ArrayLike<unknown>,
		callback: () => T,
		omitValues?: boolean,
	) => T;
	prepareFunctionPlans: (plans: readonly EncodedFunctionPlan[]) => PreparedFunctionPlan[];
	runPreparedFunction: <T>(
		plan: PreparedFunctionPlan,
		args: ArrayLike<unknown>,
		callback: () => T,
		omitValues?: boolean,
	) => T;
	enterPreparedFunction: (
		plan: PreparedFunctionPlan,
		args: ArrayLike<unknown>,
		omitValues?: boolean,
	) => PreparedCallHandle;
	close: () => void;
};
