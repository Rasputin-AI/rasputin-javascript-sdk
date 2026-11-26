/**
 * The JSON snapshot attached to an error: call tree, captured values, and timings.
 * This is the contract between the recorder and Rasputin ingest.
 * Keep in sync with `packages/~db/schemas/occurrence-runtime-state-schema.ts`.
 */
import type { RuntimeFunctionDefinition, SourcePosition } from '../source-identity/source-identity';

/**
 * What kind of work this recording belongs to.
 * HTTP requests use `http`. Browser UI work uses `interaction` or `detached`.
 */
export type RuntimeExecutionKind =
	| 'http'
	| 'serverless'
	| 'job'
	| 'scheduled'
	| 'custom'
	| 'interaction'
	| 'detached';

/** HTTP details for a request-scoped recording. Same shape as `RequestContext`. */
export type RuntimeExecutionRequest = {
	method?: string | null;
	route?: string | null;
	status?: number | null;
};

/** How a browser call was attributed to an interaction. */
export type RuntimeProvenance = 'observed' | 'inferred' | 'inferred-ambiguous' | 'unlinked';

/** Labels for one recording: what kind of work it is, and optional HTTP details. */
export type RuntimeExecutionMetadata = {
	/** `http` for a request, `interaction` for a browser gesture, and so on. */
	kind: RuntimeExecutionKind;
	/** Human-readable name you passed to `execution.createScope()`, such as `sync-invoices`. */
	name?: string;
	/** Browser event type that rooted this recording, such as `click`. */
	eventType?: string;
	/** HTTP method, route, and status when this recording is a request. */
	request?: RuntimeExecutionRequest;
};

/** A function started while this request or job was being recorded. */
export type RuntimeFunctionEnterEvent = {
	type: 'function_enter';
	/** Id of this call. Later exit or throw events use the same id. */
	callId: number;
	/** Looks up the function in `ExecutionState.functions`. */
	functionId: string;
	/** `callId` of the function that called this one, when it is also recorded. */
	parentCallId?: number;
	/**
	 * Milliseconds from the start of this request or job.
	 * Omitted when this call was not timed.
	 */
	timestampMs?: number;
	/** Arguments as captured (redacted and size-limited). Absent when not retained. */
	args?: unknown[];
	/** True when arguments were not retained. Distinct from `args: []` (called with none). */
	argsOmitted?: true;
	/**
	 * `throw` when arguments were read at throw time for a previously summarized call.
	 * Omitted means they were captured at function entry.
	 */
	capturedAt?: 'enter' | 'throw';
	/** How this call was attributed to the current browser execution. */
	provenance?: RuntimeProvenance;
};

/** A recorded function returned normally. */
export type RuntimeFunctionExitEvent = {
	type: 'function_exit';
	/** Matches the earlier `function_enter` for this call. */
	callId: number;
	/** Milliseconds from the start of this request or job. Omitted when this call was not timed. */
	timestampMs?: number;
	/** How long this call ran, in milliseconds. Omitted when not measured. */
	durationMs?: number;
	/** Return value as captured (redacted and size-limited). */
	returnValue?: unknown;
};

/** Where the exception was thrown, after stack frames are mapped back to source. */
export type RuntimeThrowLocation = {
	/** File path shown in the stack, after source maps when available. */
	file: string;
	/** Package-relative source location when Rasputin can resolve one. */
	source?: SourcePosition;
	/** Function name from the stack frame. */
	function?: string;
	line?: number;
	column?: number;
	/** True when this frame is your application code, not a dependency. */
	inApp: boolean;
};

/** A recorded function threw. This is usually the call that failed. */
export type RuntimeFunctionThrowEvent = {
	type: 'function_throw';
	/** Matches the earlier `function_enter` for this call. */
	callId: number;
	/** Milliseconds from the start of this request or job. Omitted when this call was not timed. */
	timestampMs?: number;
	/** How long this call ran before it threw, in milliseconds. Omitted when not measured. */
	durationMs?: number;
	/** The thrown value, captured the same way as other values. */
	error?: unknown;
	/** Source location of the throw, when the stack could be mapped. */
	throwLocation?: RuntimeThrowLocation;
};

/**
 * Extra successful calls of the same function that were counted instead of stored
 * in full, after `maxCapturedCallsPerFunction`.
 */
export type RuntimeFunctionCallsSuppressedEvent = {
	type: 'function_calls_suppressed';
	functionId: string;
	parentCallId?: number;
	/** When the first timed extra call happened. Omitted when none of these calls were timed. */
	timestampMs?: number;
	/** When the most recent timed extra call finished. Omitted when not measured. */
	lastTimestampMs?: number;
	/** How many extra successful calls this row stands in for. */
	suppressedCallCount: number;
	/**
	 * How many of those calls had a measured duration.
	 * Equal to `suppressedCallCount` when the group is fully timed.
	 * Omitted when every suppressed call was timed, because `totalDurationMs` already says that.
	 */
	sampledDurationCount?: number;
	/** Sum of the measured durations only. Never a stand-in for the whole group. */
	sampledDurationMs?: number;
	/** Combined run time of every extra call. Present only when each one was timed. */
	totalDurationMs?: number;
};

/** A recorded function awaited a value. Browser recordings use this for compiled `await`. */
export type RuntimeAwaitedEvent = {
	type: 'awaited';
	callId: number;
	/** Omitted when this await was not timed. */
	timestampMs?: number;
	value?: unknown;
	omitted?: true;
};

/** A compile-time observe site recorded a value on the failing execution. */
export type RuntimeExpressionObservedEvent = {
	type: 'expression_observed';
	siteId: string | number;
	callId?: number;
	/** Omitted when this observation was not timed. */
	timestampMs?: number;
	value: unknown;
};

/** One step in the recorded call history. */
export type RuntimeExecutionEvent =
	| RuntimeFunctionEnterEvent
	| RuntimeFunctionExitEvent
	| RuntimeFunctionThrowEvent
	| RuntimeFunctionCallsSuppressedEvent
	| RuntimeAwaitedEvent
	| RuntimeExpressionObservedEvent;

/** Recorder cost for this one request or job, not process-wide totals. */
export type RuntimeExecutionRecorderMetrics = {
	/** Time spent inside recorder code for this execution, in milliseconds. */
	inlineWallTimeMs: number;
};

/** What was dropped when the snapshot exceeded the 256 KiB size cap. */
export type RuntimeStateSizeTruncation = {
	reason: 'runtime_state_size_budget';
	/** Size of the snapshot before anything was dropped, in bytes. */
	originalBytes: number;
	/** Size after dropping, in bytes. */
	finalBytes: number;
	/** Size cap applied when this snapshot was truncated. */
	maximumBytes: number;
	/** Captured values cleared from the snapshot, including execution input. */
	eventValuesDropped: number;
	/** Whole call events removed. */
	eventsDropped: number;
	functionDefinitionsDropped: number;
};

/** How complete one kind of recording is for this execution. */
export type RuntimeCaptureCoverage = 'full' | 'partial' | 'none';

/**
 * Completeness of one snapshot. Values are independently observed, late-captured,
 * summarized, truncated, or unavailable — this profile describes the snapshot as
 * a whole, not that every field is a lossless JavaScript original.
 */
export type RuntimeCaptureProfile = {
	/** `automatic` when functions were wrapped for you; `manual` when you used `trace()`. */
	source: 'automatic' | 'manual' | 'scope-only';
	/**
	 * Whether enter/exit/throw events were kept for recorded function boundaries.
	 * `full` means every retained boundary is complete, not that every invocation
	 * was stored individually. Repeated successful calls may be summarized.
	 */
	functionBoundaries: RuntimeCaptureCoverage;
	/**
	 * Whether arguments and return values were stored on those events.
	 * `selective` means some helper calls omitted values to stay under the size budget.
	 */
	functionValues: 'full' | 'selective' | 'none';
	/**
	 * Whether retained calls have measured timings.
	 * `full` means every retained call was timed, including sample-every-1.
	 * `partial` or `none` means some or all durations were not measured and were omitted.
	 */
	timings: RuntimeCaptureCoverage;
};

export type RuntimeHistoryLink = {
	executionId: string;
	relationship: 'observed-write' | 'last-observed-write' | 'inferred';
	key?: string;
};

/**
 * Snapshot of the request or job that failed: which functions ran, with what
 * arguments and return values, up to the recorder's size and redaction limits.
 * Captured values are bounded JSON snapshots (special numbers are tagged), not
 * live JavaScript objects. Successful calls may be summarized.
 * Call timestamps and durations are omitted when they were not measured.
 */

export type RuntimeExecutionState = {
	version: 4;
	/**
	 * Set when duration sampling left some retained call timings unmeasured.
	 * Absent when every retained call was timed, including older fully timed
	 * recordings that never carried this field.
	 */
	durationSampling?: { policy: 'progressive' };
	/** How complete this snapshot is, and whether wrapping was automatic or manual. */
	captureProfile: RuntimeCaptureProfile;
	/** Id of this recording. Unique within the process. */
	executionId: string;
	/** When this request or job started, as an ISO timestamp. Omitted when not measured. */
	startedAt?: string;
	/** How long it had been running when the snapshot was taken, in milliseconds. Omitted when not measured. */
	durationMs?: number;
	/** Recorder cost for this execution only. */
	recorder?: RuntimeExecutionRecorderMetrics;
	/** Kind of work, optional name, and HTTP details. */
	execution: RuntimeExecutionMetadata;
	/**
	 * One input snapshot for this execution, independent of function
	 * argument capture. Present only when captured and the execution is retained.
	 */
	input?: unknown;
	/** Functions that appear in `events`, stored once each. */
	functions: RuntimeFunctionDefinition[];
	/** Call history in recorded order. Missing timestamps are not zeros and are not sorted. */
	events: RuntimeExecutionEvent[];
	/** Present when the event cap or size limit dropped data. */
	truncated?: {
		/** Events removed because of `maxEventsPerExecution`. */
		eventsDropped: number;
		/** Extra drops from the snapshot size limit. */
		size?: RuntimeStateSizeTruncation;
	};
	/** Present when capture was degraded or the retained snapshot was evicted. */
	capture?: {
		completeness: 'partial' | 'unavailable';
		reason:
			| 'process_memory_budget'
			| 'long_lived_execution_budget'
			| 'retained_state_evicted'
			| 'attribution_invariant'
			| 'plan_disabled_after_attribution_invariant'
			| 'values_off'
			| 'helpers_sparse'
			| 'value_observations_omitted'
			| 'open_execution_budget'
			| 'structural_events_truncated';
		valuesDropped?: number;
		eventsDropped?: number;
	};
	/** Exact browser compilation identity. Namespace for compact moduleIndex.planIndex. */
	buildId?: string;
	/** Successful prior executions linked by observed writes. */
	historyLinks?: RuntimeHistoryLink[];
	/** Honesty notes from the browser recorder (truncation, inferred attribution). */
	notes?: string[];
};
