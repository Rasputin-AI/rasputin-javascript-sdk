/*
 * This intentionally mirrors packages/~db/schemas/occurrence-schema.ts. The published
 * SDK cannot depend on Rasputin's private monorepo packages, while the API cannot depend on an SDK
 * package. Keeping the wire contract local to each ownership boundary avoids pulling either import
 * graph into the other; contract tests protect the serialized shape.
 */
import type { RuntimeFunctionDefinition, SourcePosition } from '../source-identity/source-identity';
/**
 * Wire-facing runtime-state types kept inside the standalone SDK package. They mirror the server
 * contract without importing the application's private `~db` graph, allowing the published SDK to
 * remain independently buildable and usable by external projects.
 */
export type RuntimeExecutionKind = 'http' | 'serverless' | 'job' | 'scheduled' | 'custom';

export type RuntimeExecutionRequest = {
	method?: string | null;
	route?: string | null;
	status?: number | null;
};

export type RuntimeExecutionMetadata = {
	kind: RuntimeExecutionKind;
	name?: string;
	request?: RuntimeExecutionRequest;
};

export type RuntimeFunctionEnterEvent = {
	type: 'function_enter';
	callId: number;
	functionId: string;
	parentCallId?: number;
	timestampMs: number;
	args: unknown[];
};

export type RuntimeFunctionExitEvent = {
	type: 'function_exit';
	callId: number;
	timestampMs: number;
	durationMs: number;
	returnValue?: unknown;
};

/** Source-mapped origin of the exception represented by a runtime-state throw event. */
export type RuntimeThrowLocation = {
	file: string;
	source?: SourcePosition;
	function?: string;
	line?: number;
	column?: number;
	inApp: boolean;
};

export type RuntimeFunctionThrowEvent = {
	type: 'function_throw';
	callId: number;
	timestampMs: number;
	durationMs: number;
	error?: unknown;
	/** Collector-derived from the occurrence's already-resolved stack before persistence. */
	throwLocation?: RuntimeThrowLocation;
};

/** Aggregates successful repeated calls that were intentionally not captured individually. */
export type RuntimeFunctionCallsSuppressedEvent = {
	type: 'function_calls_suppressed';
	functionId: string;
	parentCallId?: number;
	/** Timestamp of the first suppressed call. */
	timestampMs: number;
	/** Completion timestamp of the most recent suppressed call. */
	lastTimestampMs: number;
	suppressedCallCount: number;
	/** Aggregate wall time of the suppressed calls. */
	totalDurationMs: number;
};

export type RuntimeExecutionEvent =
	| RuntimeFunctionEnterEvent
	| RuntimeFunctionExitEvent
	| RuntimeFunctionThrowEvent
	| RuntimeFunctionCallsSuppressedEvent;

export type RuntimeExecutionRecorderMetrics = {
	/** Cumulative synchronous wall time spent in recorder-owned work for this execution. */
	inlineWallTimeMs: number;
};

/** Bounded, redacted execution state captured at the moment an error is reported. */
export type RuntimeExecutionState = {
	version: 2;
	executionId: string;
	startedAt: string;
	durationMs: number;
	/** Optional for compatibility with runtime states produced by older SDK versions. */
	recorder?: RuntimeExecutionRecorderMetrics;
	execution: RuntimeExecutionMetadata;
	/** Function metadata is stored once per execution; events keep only compact opaque IDs. */
	functions: RuntimeFunctionDefinition[];
	events: RuntimeExecutionEvent[];
	truncated?: {
		eventsDropped: number;
	};
	capture?: {
		completeness: 'partial';
		reason: 'process_memory_budget';
		valuesDropped: number;
		eventsDropped: number;
	};
};
