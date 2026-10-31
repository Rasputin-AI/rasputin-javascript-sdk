/**
 * Browser recorder wire and snapshot vocabulary.
 *
 * Interaction, detached, provenance, expression_observed, and reactive
 * stats stay here. Node does not import this file.
 */
import type { InstrumentationParamBinding } from '@rasputin-ai/core';
import type { CapturedValue } from './captured-value';

export type CaptureMode = 'structure' | 'values';

export type CaptureProfile = 'normal' | 'values-off' | 'helpers-sparse';

export type RecorderCostProfile = {
	enterMs: number;
	leaveEndMs: number;
	journalMs: number;
	resolveMs: number;
	handleAllocMs: number;
	structureMs: number;
	suppressMs: number;
	observeMs: number;
	captureMs: number;
	historyMs: number;
	statsMs: number;
	entersFull: number;
	entersStructure: number;
	entersSkip: number;
	entersSparse: number;
	observeCalls: number;
	reactiveHitMs: number;
	reactiveRepeats: number;
};

export type CaptureClass = 'full' | 'structure' | 'skip' | 'reactive-sparse';

export type Provenance = 'observed' | 'inferred' | 'inferred-ambiguous' | 'unlinked';

export type ExecutionKind = 'interaction' | 'detached';

export type FunctionIdentity = {
	functionId: string;
	name: string;
	packageName: string | null;
	packageRelativePath: string | null;
	line: number | null;
	column: number | null;
	captureClass: CaptureClass;
	moduleIndex?: number;
	planIndex?: number;
	params?: InstrumentationParamBinding[];
};

type BrowserIdentityRecord = {
	compactId: string;
	functionId: string;
	name: string;
	captureClass: CaptureClass;
	packageRelativePath?: string | null;
	line: number | null;
	column: number | null;
	siteId?: number;
	moduleIndex?: number;
	planIndex?: number;
};

export type BrowserInitOptions = {
	settlingMs?: number;
	holdMs?: number;
	captureMode?: CaptureMode;
	identities?: BrowserIdentityRecord[];
	maxStructuralEvents?: number;
	maxValueEvents?: number;
	maxCapturedCallsPerFunction?: number;
	maxRecentExecutions?: number;
	maxRetainedSnapshots?: number;
	maxHistory?: number;
	maxOpenExecutions?: number;
	profileCosts?: boolean;
};

export type FunctionEnterEvent = {
	type: 'function_enter';
	callId: number;
	functionId: string;
	parentCallId?: number;
	timestampMs: number;
	provenance: Provenance;
	args?: CapturedValue[];
	argsOmitted?: true;
	materialized?: 'throw-time';
};

type FunctionExitEvent = {
	type: 'function_exit';
	callId: number;
	timestampMs: number;
	returnValue?: CapturedValue;
};

type FunctionThrowEvent = {
	type: 'function_throw';
	callId: number;
	timestampMs: number;
	priorSuccessfulRuns?: number;
	error?:
		| { __rasputin_type: 'ErrorReference'; callId: number }
		| { name?: string; message?: string };
};

type AwaitedEvent = {
	type: 'awaited';
	callId: number;
	timestampMs: number;
	value?: CapturedValue;
	omitted?: true;
};

type CallsSuppressedEvent = {
	type: 'function_calls_suppressed';
	functionId: string;
	parentCallId?: number;
	timestampMs: number;
	suppressedCallCount: number;
};

type ExpressionObservedEvent = {
	type: 'expression_observed';
	siteId: string | number;
	callId?: number;
	timestampMs: number;
	value: CapturedValue;
};

export type StateFact = {
	key: string;
	value: CapturedValue;
	timestampMs: number;
	functionName?: string;
};

type HistoryRelationship = 'observed-write' | 'last-observed-write' | 'inferred';

export type HistoryLink = {
	executionId: string;
	relationship: HistoryRelationship;
	key?: string;
};

export type HistoryRecord = {
	executionId: string;
	kind: ExecutionKind;
	eventType?: string;
	startedAt: number;
	durationMs: number;
	functionNames: string[];
	writes: StateFact[];
};

export type RecorderEvent =
	| FunctionEnterEvent
	| FunctionExitEvent
	| FunctionThrowEvent
	| AwaitedEvent
	| CallsSuppressedEvent
	| ExpressionObservedEvent;

export type ExecutionSnapshot = {
	executionId: string;
	kind: ExecutionKind;
	eventType?: string;
	startedAt: number;
	/** Wall-clock start, only when the recorder stored Date.now() at create. */
	startedAtIso?: string;
	durationMs: number;
	provenanceNotes: string[];
	functions: FunctionIdentity[];
	events: RecorderEvent[];
	captureMode: CaptureMode;
	writes: StateFact[];
	reads: StateFact[];
	historyLinks: HistoryLink[];
	partial?: boolean;
	captureProfile?: CaptureProfile;
};

export type ExecutionSummary = {
	executionId: string;
	kind: ExecutionKind;
	eventType?: string;
	functionNames: string[];
	durationMs: number;
	hadError: boolean;
};

export type BrowserRecorderStats = {
	functionCallsObserved: number;
	functionCallsCaptured: number;
	successfulExecutionsDiscarded: number;
	errorSnapshots: number;
	activeExecutions: number;
	peakActiveExecutions: number;
	activeEstimatedBytes: number;
	peakActiveEstimatedBytes: number;
	attributionInferred: number;
	attributionInferredAmbiguous: number;
	attributionUnlinked: number;
	truncatedEvents: number;
	truncatedStructural: number;
	omittedValueObservations: number;
	expressionObservations: number;
	repeatedCallsSuppressed: number;
	executionsDroppedUnderPressure: number;
	reactiveCallbackInvocations: number;
	reactiveRecordedEntries: number;
	reactiveSparseCounted: number;
	reactiveThrows: number;
	costs?: RecorderCostProfile;
};

export type BrowserRuntimeState = {
	open: ExecutionSummary[];
	recent: ExecutionSummary[];
	snapshots: ExecutionSnapshot[];
	history: HistoryRecord[];
	stats: BrowserRecorderStats;
};

export type CallHandle = {
	leave: (value?: unknown) => unknown;
	fail: (error: unknown, liveArgs?: ArrayLike<unknown>) => void;
	end: () => void;
	run: <T>(callback: () => T) => T;
	suspend: (value?: unknown) => unknown;
	resume: (...restored: unknown[]) => unknown;
};
