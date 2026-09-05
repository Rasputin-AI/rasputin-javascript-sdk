/**
 * Public recorder contracts shared by runtime integrations and consumers. Keeping the execution and
 * event model explicit allows the same bounded state to represent HTTP requests, jobs, scheduled
 * work, and future serverless invocations without coupling the recorder to one framework lifecycle.
 */
import type {
	RuntimeExecutionEvent,
	RuntimeExecutionKind,
	RuntimeExecutionMetadata,
	RuntimeExecutionState,
	RuntimeFunctionCallsSuppressedEvent,
	RuntimeFunctionDefinition,
	RuntimeFunctionEnterEvent,
	SourcePosition,
} from '@rasputin-ai/core';
import type { EncodedFunctionPlan, PreparedFunctionPlan } from './function-plan';

export type ExecutionSourceExclusion = string | RegExp;

export type ExecutionRecorderOptions = {
	/** Disable runtime-state capture explicitly. It is enabled by SDK initializers by default. */
	enabled?: boolean;
	/** Maximum recent runtime events retained per active execution. Default: 500. */
	maxEventsPerExecution?: number;
	/** Successful calls retained per function and parent before repetitions are aggregated. Default: 3. */
	maxCapturedCallsPerFunction?: number;
	/**
	 * Process-wide estimated memory available to active execution recordings. Default: 64 MiB.
	 * When exhausted, capture degrades from values to call structure and finally metadata-only;
	 * the application is never blocked or crashed to preserve recorder completeness.
	 */
	maxActiveMemoryBytes?: number;
	/**
	 * Repo-relative files/directories to omit from runtime state. Strings support `*` and `**` globs;
	 * regular expressions match the complete function ID. Excluded calls suppress their nested subtree.
	 */
	excludeSources?: ExecutionSourceExclusion[];
	/** Additional object keys whose values should be redacted before capture. */
	redactKeys?: string[];
	maxDepth?: number;
	maxObjectKeys?: number;
	maxArrayElements?: number;
	maxStringLength?: number;
	maxSerializedValueBytes?: number;
};

export type ExecutionMetadata = RuntimeExecutionMetadata;
export type ExecutionKind = RuntimeExecutionKind;
export type ExecutionFunctionEnterEvent = RuntimeFunctionEnterEvent;
export type ExecutionFunctionCallsSuppressedEvent = RuntimeFunctionCallsSuppressedEvent;
export type ExecutionEvent = RuntimeExecutionEvent;
export type ExecutionState = RuntimeExecutionState;

export type ExecutionFunctionDescriptor = {
	name: string;
	source?: SourcePosition;
};

export type ExecutionRecorderStats = {
	/** Function hooks observed while an active execution scope exists. */
	functionCallsObserved: number;
	/** Observed calls for which a complete enter/terminal pair was captured. */
	functionCallsCaptured: number;
	/** Observed calls omitted because their source or parent subtree was excluded. */
	functionCallsExcluded: number;
	/** Values actually traversed by the bounded serializer. */
	serializedValues: number;
	/** Application value nodes visited while producing bounded snapshots. */
	serializedValueNodes: number;
	/** Bounded serialized bytes produced before values are stored in recorder events. */
	serializedValueBytes: number;
	errorSnapshots: number;
	successfulExecutionsDiscarded: number;
	truncatedEvents: number;
	repeatedCallsSuppressed: number;
	activeExecutions: number;
	peakActiveExecutions: number;
	activeEstimatedBytes: number;
	peakActiveEstimatedBytes: number;
	memoryPressureExecutions: number;
	memoryPressureDegradations: number;
	valuesDroppedByMemoryBudget: number;
	eventsDroppedByMemoryBudget: number;
	partialErrorSnapshots: number;
	measuredExecutions: number;
	totalInlineWallTimeMs: number;
	maxInlineWallTimeMs: number;
};

export type ExecutionScope = {
	run: <T>(callback: () => T) => T;
	getErrorState: (
		error: unknown,
		metadata?: Partial<ExecutionMetadata>,
	) => ExecutionState | undefined;
	finish: (metadata?: Partial<ExecutionMetadata>) => void;
};

export type RasputinExecution = {
	createScope: (metadata: ExecutionMetadata) => ExecutionScope;
	/** Define a logical non-HTTP execution such as a job, worker cycle, or scheduled task. */
	run: <T>(metadata: ExecutionMetadata, callback: () => T) => T;
	getErrorState: (
		error: unknown,
		metadata?: Partial<ExecutionMetadata>,
	) => ExecutionState | undefined;
	/** Internal primitive used by SDK-owned source instrumentation. */
	runFunction: <T>(
		definition: RuntimeFunctionDefinition | string,
		args: ArrayLike<unknown>,
		callback: () => T,
	) => T;
	/** Internal prepared-plan path used by automatic instrumentation. */
	runFunctionPlans: <T>(
		plans: readonly EncodedFunctionPlan[],
		planIndex: number,
		args: ArrayLike<unknown>,
		callback: () => T,
	) => T;
	/** Resolve a module plan table once so generated wrappers can bind to prepared plans. */
	prepareFunctionPlans: (plans: readonly EncodedFunctionPlan[]) => PreparedFunctionPlan[];
	/** Internal primitive used after a module's function plans have been resolved. */
	runPreparedFunction: <T>(
		plan: PreparedFunctionPlan,
		args: ArrayLike<unknown>,
		callback: () => T,
	) => T;
	/** Manual fallback for runtimes/build systems without automatic instrumentation. */
	trace: <TThis, TArgs extends unknown[], TResult>(
		definition: string | ExecutionFunctionDescriptor,
		fn: (this: TThis, ...args: TArgs) => TResult,
	) => (this: TThis, ...args: TArgs) => TResult;
	getStats: () => ExecutionRecorderStats;
};
