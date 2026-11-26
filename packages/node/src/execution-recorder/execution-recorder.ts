/**
 * The execution recorder retains a bounded, concurrent-safe history only while a logical execution
 * is active, discards successful histories, and makes the matching snapshot available when an error
 * escapes. This is the core safety boundary for attaching useful runtime state to an exception
 * without allowing telemetry failures or unbounded storage to affect the host application.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
	type ErrorObservation,
	functionMetricsTraceDeclaration,
	type RuntimeCaptureProfile,
	type RuntimeExecutionEvent,
	type RuntimeFunctionDefinition,
	rasputinOmitted,
	rasputinTagKind,
	runtimeFunctionId,
} from '@rasputin-ai/core';
import {
	definitionFromEncodedPlan,
	type EncodedFunctionPlan,
	encodedPlanOmitsCallValues,
	passthroughHandle,
	runExactlyOnce,
} from '@rasputin-ai/recorder';
import { paramsForRuntimeFunction } from '../auto-instrumentation/instrumentation-manifest-registry';
import type { ExecutionMetricsState } from '../execution-metrics/execution-metrics-collector';
import { createMetricsOnlyRuntime } from '../function-metrics/create-metrics-only-runtime';
import { functionMetricDeclarationFor } from '../function-metrics/function-metric-declaration-registry';
import { internPreparedMetrics } from '../function-metrics/intern-prepared-metrics';
import {
	completeMetricsResult,
	finishMetricsCall,
	startMetricsCall,
} from '../function-metrics/settle-function-metrics';
import { planCallDuration } from '../runtime-timing/call-duration';
import { planExecutionDuration } from '../runtime-timing/execution-duration';
import {
	resolveExecutionRecordingMode,
	sanitizeFullCaptureDurationMs,
} from './adaptive-recording-options';
import {
	bindingForObservation,
	inertErrorObservation,
	mintErrorObservation,
	type ObservationProvenance,
} from './error-observation';
import {
	executionOutcomeFailed,
	executionTypeKey,
	isHttpClientErrorStatus,
} from './execution-identity';
import {
	ARGS_OMITTED,
	type CompactSuppression,
	type ExecutionJournal,
	ExecutionJournalPool,
	type JournalRuntimeEvent,
	KIND_EXIT,
	KIND_THROW,
	sanitizeJournalCapacity,
	TIMING_UNAVAILABLE,
	tagOrdinaryAndSessionCapture,
	tagSessionCapture,
} from './execution-journal';
import type { ExecutionRecorderHooks, SessionCaptureView } from './execution-recorder-hooks';
import type {
	ExecutionMetadata,
	ExecutionRecorderOptions,
	ExecutionRuntime,
	ExecutionState,
	PreparedCallHandle,
} from './execution-recorder-types';
import { estimatedCallBytesFor, type PreparedFunctionPlan } from './function-plan';
import {
	asFullyTimedEvents,
	eventsAreFullyTimed,
	retainedTimingsCoverage,
} from './publish-runtime-state';
import { type RecorderMemoryAllocation, RecorderMemoryBudget } from './recorder-memory-budget';
import { enforceRuntimeStateSizeBudget } from './runtime-state-size-budget';
import { createSafeSerializer, type SafeSerializer } from './safe-serialize';
import { createSourceExclusionMatcher } from './source-exclusions';
import { warnIfMissingAsyncContextFrame } from './warn-missing-async-context-frame';

type RepeatedCallGroup = {
	observedCalls: number;
	functionId: string;
	runtimePlanId: number;
	suppressed?: CompactSuppression;
};

type RepeatedCallPlanSlot = {
	root?: RepeatedCallGroup;
	lastParentCallId?: number;
	lastParentGroup?: RepeatedCallGroup;
	byParent?: Map<number, RepeatedCallGroup>;
};

type CachedRuntimeState = {
	events: RuntimeExecutionEvent[];
	functions: RuntimeFunctionDefinition[];
	truncated?: { eventsDropped: number };
	capture?: ExecutionState['capture'];
};

type ActiveExecution = {
	executionId: string;
	storageGeneration: number;
	startedAtMs: number;
	startedAtNs: bigint;
	inlineRecorderTimeNs: bigint;
	execution: ExecutionMetadata;
	journal?: ExecutionJournal;
	cachedState?: CachedRuntimeState;
	repeatedCalls?: Map<number, RepeatedCallPlanSlot>;
	capturedErrors: WeakMap<object, number>;
	nextCallId: number;
	inFlightCalls: number;
	finished: boolean;
	hasError: boolean;
	runFailed?: boolean;
	evidenceDiscarded?: boolean;
	finishedAtNs?: bigint;
	memory: RecorderMemoryAllocation;
	partialSnapshotCounted: boolean;
	sawAutomatic: boolean;
	sawManual: boolean;
	lateCapturedCallIds?: Set<number>;
	retainedForError?: boolean;
	evicted?: boolean;
	budgetExpired?: boolean;
	attributionDegraded?: boolean;
	disabledPlanEncountered?: boolean;
	captureValues: boolean;
	policySnapshot: ReadonlyMap<string, number>;
	resolvedExecutionKey?: string;
	adaptiveActivated?: boolean;
	sessionCaptureSnapshot: ReadonlyMap<string, SessionCaptureView>;
	serializer?: SafeSerializer;
	sessionExcludes?: (definition: RuntimeFunctionDefinition) => boolean;
	sessionMaxCapturedCalls?: number;
	sessionHoldNs?: bigint;
	sessionRedactKeys?: string[];
	retainSuccess?: boolean;
	sessionId?: string;
	sessionReserved?: boolean;
	sessionRecordingEnqueued?: boolean;
	metricsExecutionHandle?: number;
	metricsExecutionKey?: string;
	executionMetrics?: ExecutionMetricsState;
	/** Frozen snapshot from the first `captureInput` call. */
	inputSnapshot?: { ordinary?: unknown; sessionId?: string; sessionValue?: unknown };
};

type ExecutionStore = {
	recording: ActiveExecution;
	currentCallId?: number;
	currentFunctionId?: string;
	suppressCapture?: boolean;
	sessionSuppressCapture?: boolean;
};

const DEFAULT_MAX_ACTIVE_MEMORY_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_CAPTURED_CALLS_PER_FUNCTION = 1;
const DEFAULT_MAX_EXECUTION_HOLD_MS = 60_000;
const DEFAULT_MAX_RETAINED_ERROR_RECORDINGS = 32;
const EMPTY_ARGS: ArrayLike<unknown> = [];
const phaseTimingEnabled = process.env.RASPUTIN_RECORDER_PHASE_TIMING === '1';

const manualFunctionDefinition = (value: string): RuntimeFunctionDefinition => {
	const located = /^(.+):([^:@]+)@(\d+):(\d+)$/.exec(value);
	const named = located ? undefined : /^(.+):([^:@]+)$/.exec(value);
	const path = located?.[1] ?? named?.[1];
	const name = located?.[2] ?? named?.[2] ?? value;
	const source = path
		? {
				packageRelativePath: path.replaceAll('\\', '/').replace(/^\.\//, ''),
				...(located?.[3] ? { line: Number(located[3]) } : {}),
				...(located?.[4] ? { column: Number(located[4]) } : {}),
			}
		: undefined;
	const definition = { name, ...(source ? { source } : {}) };
	return { ...definition, functionId: runtimeFunctionId(definition) };
};

const normalizeFunctionDefinition = (
	value: RuntimeFunctionDefinition | string,
): RuntimeFunctionDefinition =>
	typeof value === 'string' ? manualFunctionDefinition(value) : value;

const elapsedMs = (startedAtNs: bigint, endedAtNs = process.hrtime.bigint()) =>
	Number(endedAtNs - startedAtNs) / 1_000_000;

const roundedMilliseconds = (nanoseconds: bigint) =>
	Math.round((Number(nanoseconds) / 1_000_000) * 10_000) / 10_000;

const addRecorderTime = (recording: ActiveExecution, nanoseconds: bigint) => {
	if (!phaseTimingEnabled || nanoseconds <= 0n) return;
	recording.inlineRecorderTimeNs += nanoseconds;
};

const mapArrayLike = <T>(
	args: ArrayLike<unknown>,
	map: (value: unknown, index: number) => T,
): T[] => {
	const mapped = new Array<T>(args.length);
	for (let index = 0; index < args.length; index++) {
		mapped[index] = map(args[index], index);
	}
	return mapped;
};

const notifyObserver = (observer: (value: unknown) => void, value: unknown) => {
	try {
		observer(value);
	} catch {
		// Recorder failures must not replace an application's result or thrown error.
	}
};

const observeRecordedCallback = function __rasputinHandleRun__<T>(
	recording: ActiveExecution,
	recorderStartedAtNs: bigint,
	callback: () => T,
	onReturn: (value: unknown) => void,
	onThrow: (error: unknown) => void,
): T {
	const callbackStartedAtNs = phaseTimingEnabled ? process.hrtime.bigint() : recorderStartedAtNs;
	const recordExitWork = (callbackEndedAtNs: bigint) => {
		if (!phaseTimingEnabled) return;
		addRecorderTime(recording, callbackStartedAtNs - recorderStartedAtNs);
		addRecorderTime(recording, process.hrtime.bigint() - callbackEndedAtNs);
	};

	let result: T;
	try {
		result = callback();
	} catch (error) {
		notifyObserver(onThrow, error);
		recordExitWork(phaseTimingEnabled ? process.hrtime.bigint() : recorderStartedAtNs);
		throw error;
	}

	notifyObserver(onReturn, result);
	recordExitWork(phaseTimingEnabled ? process.hrtime.bigint() : recorderStartedAtNs);
	return result;
};

const emptyStats = {
	functionCallsObserved: 0,
	functionCallsCaptured: 0,
	functionCallsExcluded: 0,
	serializedValues: 0,
	serializedValueNodes: 0,
	serializedValueBytes: 0,
	errorSnapshots: 0,
	successfulExecutionsDiscarded: 0,
	truncatedEvents: 0,
	repeatedCallsSuppressed: 0,
	activeExecutions: 0,
	peakActiveExecutions: 0,
	memoryPressureExecutions: 0,
	memoryPressureDegradations: 0,
	valuesDroppedByMemoryBudget: 0,
	eventsDroppedByMemoryBudget: 0,
	partialErrorSnapshots: 0,
	measuredExecutions: 0,
	totalInlineWallTimeMs: 0,
	maxInlineWallTimeMs: 0,
	activeEstimatedBytes: 0,
	peakActiveEstimatedBytes: 0,
	journalPoolHits: 0,
	journalPoolMisses: 0,
	journalPoolSize: 0,
	journalAllocatedCapacity: 0,
	attributionDegradations: 0,
	adaptiveLightExecutions: 0,
	adaptiveFullExecutions: 0,
	adaptiveActivations: 0,
	adaptiveNotifyFailures: 0,
	adaptiveRefreshFailures: 0,
	lastAdaptiveFailureKind: null,
};

const noOpExecution: ExecutionRuntime = {
	createScope: () => ({
		run: (callback) => callback(),
		getErrorState: () => undefined,
		observeError: () => inertErrorObservation(),
		finish: () => {},
		mergeMetadata: () => {},
		captureInput: () => {},
	}),
	getErrorState: () => undefined,
	runFunction: (_functionId, _args, callback) => callback(),
	runFunctionPlans: (_plans, _planIndex, _args, callback) => callback(),
	prepareFunctionPlans: () => [],
	runPreparedFunction: (_plan, _args, callback) => callback(),
	enterPreparedFunction: () => ({
		leave: (value) => value,
		fail: () => {},
		end: () => {},
		run: (callback) => callback(),
		suspend: (value) => value,
		resume: (value) => value,
	}),
	trace: (_functionId, fn) => fn,
	getStats: () => ({ ...emptyStats }),
	close: () => {},
};

const mergeExecutionMetadata = (
	target: ExecutionMetadata,
	metadata: Partial<ExecutionMetadata>,
) => {
	if (metadata.kind) target.kind = metadata.kind;
	if (metadata.name !== undefined) target.name = metadata.name;
	if (metadata.request) target.request = { ...target.request, ...metadata.request };
};

const newRepeatedGroup = (plan: PreparedFunctionPlan): RepeatedCallGroup => ({
	observedCalls: 0,
	functionId: plan.functionId,
	runtimePlanId: plan.runtimePlanId,
});

const newSuppression = (
	group: RepeatedCallGroup,
	parentCallId: number | undefined,
	startedAtNs: bigint,
	endedAtNs: bigint,
	timed: boolean,
): CompactSuppression => {
	const durationNs = timed ? endedAtNs - startedAtNs : 0n;
	return {
		count: 1,
		firstTimestampNs: timed ? startedAtNs : 0n,
		lastTimestampNs: timed ? endedAtNs : 0n,
		sampledDurationNs: durationNs,
		sampledDurationCount: timed ? 1 : 0,
		firstTimed: timed,
		lastTimed: timed,
		functionId: group.functionId,
		runtimePlanId: group.runtimePlanId,
		...(parentCallId === undefined ? {} : { parentCallId }),
		storageIndex: -1,
		retainedIndex: -1,
	};
};

const EMPTY_POLICY_SNAPSHOT: ReadonlyMap<string, number> = new Map();
const EMPTY_SESSION_SNAPSHOT: ReadonlyMap<string, SessionCaptureView> = new Map();

/** Bounded, error-only execution recorder for application functions. */
export const createExecutionRecorder = (
	options: ExecutionRecorderOptions | undefined,
	hooks: ExecutionRecorderHooks = {},
): ExecutionRuntime => {
	if (!options?.enabled) {
		return hooks.functionMetrics || hooks.executionMetrics
			? createMetricsOnlyRuntime({
					functionMetrics: hooks.functionMetrics,
					executionMetrics: hooks.executionMetrics,
					durationSampler: hooks.durationSampler,
				})
			: noOpExecution;
	}
	const functionMetrics = hooks.functionMetrics;
	const executionMetrics = hooks.executionMetrics;
	const durationSampler = hooks.durationSampler;

	const metricsExecutionHandleFor = (recording: ActiveExecution) => {
		if (!functionMetrics) return undefined;
		const key = executionTypeKey(recording.execution);
		if (recording.metricsExecutionKey === key) return recording.metricsExecutionHandle;
		recording.metricsExecutionKey = key;
		recording.metricsExecutionHandle = functionMetrics.internExecutionKey(key);
		return recording.metricsExecutionHandle;
	};

	warnIfMissingAsyncContextFrame();

	const adaptiveEnabled = resolveExecutionRecordingMode(options) === 'adaptive';
	const fullCaptureDurationMs = sanitizeFullCaptureDurationMs(options.dynamicFullCaptureDurationMs);
	const trackCallers = durationSampler !== undefined;
	const readCallClock = (): bigint => process.hrtime.bigint();
	const tryCallClock = (): bigint | undefined => {
		try {
			return readCallClock();
		} catch {
			return undefined;
		}
	};
	const invocationStart = (measure: boolean): { timed: boolean; startedAtNs: bigint } => {
		if (!measure) return { timed: false, startedAtNs: 0n };
		const startedAtNs = tryCallClock();
		if (startedAtNs === undefined) return { timed: false, startedAtNs: 0n };
		return { timed: true, startedAtNs };
	};
	const nowMs = () => hooks.nowMs?.() ?? Date.now();
	const localActivations = new Map<string, number>();
	const policySnapshotFor = (): ReadonlyMap<string, number> =>
		hooks.policySnapshot?.() ?? localActivations;
	const keyIsActive = (snapshot: ReadonlyMap<string, number>, key: string, atMs: number) => {
		const expiresAt = snapshot.get(key);
		return expiresAt !== undefined && expiresAt > atMs;
	};
	const captureValuesFor = (
		metadata: ExecutionMetadata,
		snapshot: ReadonlyMap<string, number>,
		atMs: number,
	) => {
		if (!adaptiveEnabled) return true;
		const key = executionTypeKey(metadata);
		if (!key) return false;
		return keyIsActive(snapshot, key, atMs);
	};

	const storage = new AsyncLocalStorage<ExecutionStore>();
	const currentStore = (): ExecutionStore | undefined => {
		try {
			return storage.getStore();
		} catch {
			return undefined;
		}
	};

	const degradeAttribution = (recording: ActiveExecution, plan?: PreparedFunctionPlan) => {
		if (!recording.attributionDegraded) {
			recording.attributionDegraded = true;
			stats.attributionDegradations++;
			const eventsDropped = Math.max(
				1,
				recording.journal?.dropped ?? recording.memory.eventsDropped,
			);
			recording.cachedState = {
				events: [],
				functions: [],
				truncated: { eventsDropped },
				capture: {
					completeness: 'unavailable',
					reason: 'attribution_invariant',
					valuesDropped: recording.memory.valuesDropped,
					eventsDropped,
				},
			};
		}
		if (plan) plan.disabled = true;
	};

	const noteDisabledPlan = (recording: ActiveExecution) => {
		if (recording.finished || recording.evicted || recording.attributionDegraded) return;
		recording.disabledPlanEncountered = true;
	};
	const maxEventsPerExecution = sanitizeJournalCapacity(options.maxEventsPerExecution);
	const maxCapturedCallsPerFunction = Math.max(
		1,
		Math.floor(options.maxCapturedCallsPerFunction ?? DEFAULT_MAX_CAPTURED_CALLS_PER_FUNCTION),
	);
	const maxActiveMemoryBytes = Math.max(
		0,
		Math.floor(options.maxActiveMemoryBytes ?? DEFAULT_MAX_ACTIVE_MEMORY_BYTES),
	);
	const maxExecutionHoldNs =
		BigInt(Math.max(1, Math.floor(options.maxExecutionHoldMs ?? DEFAULT_MAX_EXECUTION_HOLD_MS))) *
		1_000_000n;
	const maxRetainedErrorRecordings = Math.max(
		1,
		Math.floor(options.maxRetainedErrorRecordings ?? DEFAULT_MAX_RETAINED_ERROR_RECORDINGS),
	);
	const liveRecordings: ActiveExecution[] = [];
	let lastSweepNs = 0n;
	const sweepIntervalNs =
		maxExecutionHoldNs / 4n < 50_000_000n ? maxExecutionHoldNs / 4n : 50_000_000n;
	const memoryBudget = new RecorderMemoryBudget(
		maxActiveMemoryBytes,
		options.maxSerializedValueBytes ?? 16 * 1024,
	);
	const serializer = createSafeSerializer(options);
	const excludesSource = createSourceExclusionMatcher(options.excludeSources);
	const journalPool = new ExecutionJournalPool(maxEventsPerExecution);
	const plansByRuntimeId: Array<PreparedFunctionPlan | undefined> = [];
	let executionCounter = 0;
	let nextRuntimePlanId = 1;
	const internedPlans = new Map<string, PreparedFunctionPlan>();
	const preparedModules = new WeakMap<readonly EncodedFunctionPlan[], PreparedFunctionPlan[]>();
	const owner = {};
	const ownerGeneration = 1;
	let storageClock = 0;
	let occurrenceCounter = 0;
	const recordingsById = new Map<string, ActiveExecution>();
	const evictedRecordingIds: string[] = [];
	const retainedErrorRecordings: ActiveExecution[] = [];
	const phases = phaseTimingEnabled ? { alsNs: 0n, materializeNs: 0n } : undefined;
	const stats = {
		functionCallsObserved: 0,
		functionCallsCaptured: 0,
		functionCallsExcluded: 0,
		serializedValues: 0,
		serializedValueNodes: 0,
		serializedValueBytes: 0,
		errorSnapshots: 0,
		successfulExecutionsDiscarded: 0,
		truncatedEvents: 0,
		repeatedCallsSuppressed: 0,
		activeExecutions: 0,
		peakActiveExecutions: 0,
		partialErrorSnapshots: 0,
		measuredExecutions: 0,
		totalInlineWallTimeMs: 0,
		maxInlineWallTimeMs: 0,
		attributionDegradations: 0,
		adaptiveLightExecutions: 0,
		adaptiveFullExecutions: 0,
		adaptiveActivations: 0,
	};

	const addPhase = (key: keyof NonNullable<typeof phases>, nanoseconds: bigint) => {
		if (phases && nanoseconds > 0n) phases[key] += nanoseconds;
	};

	const recordInlineTiming = (recording: ActiveExecution) => {
		const inlineWallTimeMs = roundedMilliseconds(recording.inlineRecorderTimeNs);
		stats.measuredExecutions++;
		stats.totalInlineWallTimeMs =
			Math.round((stats.totalInlineWallTimeMs + inlineWallTimeMs) * 10_000) / 10_000;
		stats.maxInlineWallTimeMs = Math.max(stats.maxInlineWallTimeMs, inlineWallTimeMs);
	};

	type CallCapturePolicy = {
		ordinary: boolean;
		sessionValues: boolean;
		captureValues: boolean;
		sessionId?: string;
		serializer?: SafeSerializer;
	};

	const EMPTY_POLICY: CallCapturePolicy = {
		ordinary: false,
		sessionValues: false,
		captureValues: false,
	};

	const freezeAndCount = (value: unknown, encodeSerializer: SafeSerializer = serializer) => {
		const frozen = encodeSerializer.freeze(value);
		stats.serializedValues++;
		stats.serializedValueNodes += frozen.visitedNodes;
		stats.serializedValueBytes += frozen.estimatedBytes;
		return frozen;
	};

	const captureValue = (
		recording: ActiveExecution,
		value: unknown,
		encodeSerializer: SafeSerializer = serializer,
	): unknown => {
		try {
			return memoryBudget.captureValue(recording.memory, value, (item) =>
				freezeAndCount(item, encodeSerializer),
			);
		} catch {
			return { __rasputin_type: 'unserializable' };
		}
	};

	const sessionExcludedFor = (store: ExecutionStore, plan: PreparedFunctionPlan) =>
		Boolean(store.sessionSuppressCapture) ||
		Boolean(store.recording.sessionExcludes?.(plan.definition));

	const capturePolicyFor = (
		recording: ActiveExecution,
		store: ExecutionStore,
		plan: PreparedFunctionPlan,
		observedCalls: number,
	): CallCapturePolicy => {
		const sessionId = sessionExcludedFor(store, plan) ? undefined : recording.sessionId;
		return {
			ordinary: recording.captureValues && observedCalls <= maxCapturedCallsPerFunction,
			sessionValues:
				Boolean(sessionId) &&
				observedCalls <= (recording.sessionMaxCapturedCalls ?? maxCapturedCallsPerFunction),
			captureValues: recording.captureValues,
			...(sessionId ? { sessionId, serializer: recording.serializer ?? serializer } : {}),
		};
	};

	const throwPolicyFrom = (policy: CallCapturePolicy): CallCapturePolicy => ({
		ordinary: policy.captureValues,
		sessionValues: Boolean(policy.sessionId),
		captureValues: policy.captureValues,
		...(policy.sessionId ? { sessionId: policy.sessionId, serializer: policy.serializer } : {}),
	});

	const packCapturedValue = (
		policy: CallCapturePolicy,
		ordinaryValue: unknown,
		sessionValue: unknown,
	) => {
		if (policy.ordinary && policy.sessionValues && policy.sessionId) {
			return tagOrdinaryAndSessionCapture(policy.sessionId, sessionValue, ordinaryValue);
		}
		if (policy.sessionValues && policy.sessionId) {
			return tagSessionCapture(policy.sessionId, sessionValue);
		}
		return ordinaryValue;
	};

	const encodeEventValues = (
		recording: ActiveExecution,
		events: JournalRuntimeEvent[],
		includeSessionId?: string,
	): RuntimeExecutionEvent[] => {
		const encode = (includeSessionId ? (recording.serializer ?? serializer) : serializer).encode;
		const sessionCallIds =
			includeSessionId === undefined
				? undefined
				: new Set(
						events.flatMap((event) =>
							event.type === 'function_enter' && event.sessionCaptureId === includeSessionId
								? [event.callId]
								: [],
						),
					);
		const mapped: RuntimeExecutionEvent[] = [];
		for (const event of events) {
			if (includeSessionId !== undefined) {
				if (
					(event.type === 'function_enter' || event.type === 'function_exit') &&
					event.sessionCaptureId !== includeSessionId
				) {
					continue;
				}
				if (event.type === 'function_throw' && !sessionCallIds?.has(event.callId)) continue;
				if (
					event.type === 'function_calls_suppressed' &&
					!events.some(
						(candidate) =>
							candidate.type === 'function_enter' &&
							candidate.functionId === event.functionId &&
							candidate.sessionCaptureId === includeSessionId,
					)
				) {
					continue;
				}
			}
			if (event.type === 'function_enter') {
				const next: RuntimeExecutionEvent = {
					type: event.type,
					callId: event.callId,
					functionId: event.functionId,
					...(event.timestampMs === undefined ? {} : { timestampMs: event.timestampMs }),
					...(event.parentCallId === undefined ? {} : { parentCallId: event.parentCallId }),
					...(event.capturedAt === undefined ? {} : { capturedAt: event.capturedAt }),
					...(event.provenance === undefined ? {} : { provenance: event.provenance }),
				};
				if (includeSessionId !== undefined) {
					if (event.sessionArgs === undefined) {
						mapped.push({ ...next, argsOmitted: true as const });
						continue;
					}
					mapped.push({
						...next,
						args: event.sessionArgs.map((argument) => encode(argument)),
					});
					continue;
				}
				const keepOrdinary = event.ordinaryCapture || event.sessionCaptureId === undefined;
				if (!keepOrdinary || event.argsOmitted) {
					mapped.push({ ...next, argsOmitted: true as const });
					continue;
				}
				if (event.args === undefined) {
					mapped.push(next);
					continue;
				}
				mapped.push({ ...next, args: event.args.map((argument) => encode(argument)) });
				continue;
			}
			if (event.type === 'function_exit') {
				const next: RuntimeExecutionEvent = {
					type: event.type,
					callId: event.callId,
					...(event.timestampMs === undefined ? {} : { timestampMs: event.timestampMs }),
					...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
				};
				if (includeSessionId !== undefined) {
					if (!Object.hasOwn(event, 'sessionReturnValue')) {
						mapped.push(next);
						continue;
					}
					mapped.push({ ...next, returnValue: encode(event.sessionReturnValue) });
					continue;
				}
				const keepOrdinary = event.ordinaryCapture || event.sessionCaptureId === undefined;
				if (!keepOrdinary || event.returnValue === undefined) {
					mapped.push(next);
					continue;
				}
				mapped.push({ ...next, returnValue: encode(event.returnValue) });
				continue;
			}
			if (event.type === 'function_throw') {
				mapped.push({
					type: event.type,
					callId: event.callId,
					...(event.timestampMs === undefined ? {} : { timestampMs: event.timestampMs }),
					...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
					error: encode(event.error),
				});
				continue;
			}
			mapped.push(event);
		}
		return mapped;
	};

	const captureArgs = (
		recording: ActiveExecution,
		omitCallValues: boolean,
		args: ArrayLike<unknown>,
		encodeSerializer: SafeSerializer,
	) => {
		if (omitCallValues) return mapArrayLike(args, () => rasputinOmitted());
		return mapArrayLike(args, (argument) => captureValue(recording, argument, encodeSerializer));
	};

	const enterPayload = (
		recording: ActiveExecution,
		omitCallValues: boolean,
		args: ArrayLike<unknown>,
		policy: CallCapturePolicy,
	): unknown => {
		if (!policy.ordinary && !policy.sessionValues) return ARGS_OMITTED;
		const sessionSerializer = policy.serializer ?? serializer;
		if (
			omitCallValues ||
			!policy.ordinary ||
			!policy.sessionValues ||
			sessionSerializer === serializer
		) {
			const shared = policy.ordinary
				? captureArgs(recording, omitCallValues, args, serializer)
				: captureArgs(recording, omitCallValues, args, sessionSerializer);
			return packCapturedValue(policy, shared, shared);
		}
		return packCapturedValue(
			policy,
			captureArgs(recording, false, args, serializer),
			captureArgs(recording, false, args, sessionSerializer),
		);
	};

	const exitPayload = (
		recording: ActiveExecution,
		omitCallValues: boolean,
		value: unknown,
		policy: CallCapturePolicy,
	): unknown => {
		if (!policy.ordinary && !policy.sessionValues) return ARGS_OMITTED;
		const sessionSerializer = policy.serializer ?? serializer;
		if (
			omitCallValues ||
			!policy.ordinary ||
			!policy.sessionValues ||
			sessionSerializer === serializer
		) {
			const shared = omitCallValues
				? rasputinOmitted()
				: captureValue(recording, value, policy.ordinary ? serializer : sessionSerializer);
			return packCapturedValue(policy, shared, shared);
		}
		return packCapturedValue(
			policy,
			captureValue(recording, value, serializer),
			captureValue(recording, value, sessionSerializer),
		);
	};

	const admitSession = (recording: ActiveExecution, session: SessionCaptureView) => {
		recording.retainSuccess = true;
		recording.sessionId = session.sessionId;
		if (session.serializer) recording.serializer = session.serializer;
		if (session.redactKeys?.length) recording.sessionRedactKeys = session.redactKeys;
		if (session.excludeSources?.length) {
			recording.sessionExcludes = createSourceExclusionMatcher(session.excludeSources);
		}
		if (session.maxCapturedCallsPerFunction !== undefined) {
			recording.sessionMaxCapturedCalls = Math.max(
				1,
				Math.round(session.maxCapturedCallsPerFunction),
			);
		}
		if (session.maxExecutionHoldMs !== undefined) {
			recording.sessionHoldNs =
				BigInt(Math.max(1, Math.round(session.maxExecutionHoldMs))) * 1_000_000n;
		}
	};

	const skipCapture = (store: ExecutionStore, plan: PreparedFunctionPlan) =>
		store.suppressCapture || plan.excluded;

	// A new store is only for a new call id. Sampling reads the caller from the
	// store the call is already in, so repeated calls do not enter async context.
	const callStoreFor = (
		store: ExecutionStore,
		functionId: string,
		callId: number,
		sessionSuppress: boolean,
	): ExecutionStore => {
		const next: ExecutionStore = {
			...store,
			currentCallId: callId,
			...(sessionSuppress ? { sessionSuppressCapture: true } : {}),
		};
		if (trackCallers) next.currentFunctionId = functionId;
		return next;
	};

	// trace() callbacks can await without a suspend handle. The caller id has to
	// live on the async scope run() already opens, and only while sampling is on.
	const samplingStore = (store: ExecutionStore, functionId: string): ExecutionStore => {
		return trackCallers ? { ...store, currentFunctionId: functionId } : store;
	};

	const sessionBodyStore = (store: ExecutionStore, sessionExcluded: boolean): ExecutionStore =>
		sessionExcluded ? { ...store, sessionSuppressCapture: true } : store;

	const recorderForceMeasure = (recording: ActiveExecution) =>
		!(
			adaptiveEnabled &&
			recording.resolvedExecutionKey !== undefined &&
			!recording.captureValues &&
			!recording.retainSuccess
		);

	const planInvocationDuration = (
		recording: ActiveExecution,
		plan: PreparedFunctionPlan,
		callerFunctionId: string | undefined,
	) =>
		planCallDuration(durationSampler, {
			forceMeasure: recorderForceMeasure(recording),
			executionType: executionTypeKey(recording.execution),
			callerFunctionId: callerFunctionId ?? '',
			functionId: plan.functionId,
		});

	const capturedCallLimitFor = (recording: ActiveExecution) =>
		Math.max(maxCapturedCallsPerFunction, recording.sessionMaxCapturedCalls ?? 0);

	const tryAdmitLiveSession = (recording: ActiveExecution) => {
		if (recording.retainSuccess || recording.finished) return;
		const key = executionTypeKey(recording.execution);
		if (!key) return;
		const peek = hooks.sessionCaptureSnapshot?.().get(key);
		if (!peek || peek.expiresAtMs <= recording.startedAtMs) return;
		const live = hooks.consumeSession?.(key, peek.sessionId);
		if (!live) return;
		admitSession(recording, live);
		recording.sessionReserved = true;
	};

	const setCaptureValues = (recording: ActiveExecution, next: boolean) => {
		if (recording.captureValues === next) return;
		recording.captureValues = next;
		if (!adaptiveEnabled) return;
		if (next) {
			stats.adaptiveLightExecutions = Math.max(0, stats.adaptiveLightExecutions - 1);
			stats.adaptiveFullExecutions++;
			return;
		}
		stats.adaptiveFullExecutions = Math.max(0, stats.adaptiveFullExecutions - 1);
		stats.adaptiveLightExecutions++;
	};

	const detachSession = (recording: ActiveExecution) => {
		if (!recording.sessionId) return;
		delete recording.sessionId;
		delete recording.sessionReserved;
		delete recording.retainSuccess;
		delete recording.serializer;
		delete recording.sessionRedactKeys;
		delete recording.sessionExcludes;
		delete recording.sessionMaxCapturedCalls;
		delete recording.sessionHoldNs;
	};

	const applyExecutionIdentity = (recording: ActiveExecution) => {
		if (recording.finished) return;
		const key = executionTypeKey(recording.execution);
		if (!key || recording.resolvedExecutionKey === key) return;
		detachSession(recording);
		recording.resolvedExecutionKey = key;
		if (adaptiveEnabled) {
			setCaptureValues(
				recording,
				keyIsActive(recording.policySnapshot, key, recording.startedAtMs),
			);
		}
		const session = recording.sessionCaptureSnapshot.get(key);
		if (session && session.expiresAtMs > recording.startedAtMs) {
			admitSession(recording, session);
		}
	};

	const reserveSession = (recording: ActiveExecution) => {
		if (!recording.sessionId || recording.sessionReserved || !hooks.consumeSession) return;
		const key = executionTypeKey(recording.execution);
		const reserved = key ? hooks.consumeSession(key, recording.sessionId) : undefined;
		if (reserved) {
			recording.sessionReserved = true;
			return;
		}
		detachSession(recording);
	};

	const maybeActivateAdaptive = (recording: ActiveExecution) => {
		if (!adaptiveEnabled || recording.adaptiveActivated) return;
		if (isHttpClientErrorStatus(recording.execution.request?.status)) return;
		const key = executionTypeKey(recording.execution);
		if (!key) return;
		const atMs = nowMs();
		const snapshot = policySnapshotFor();
		if (keyIsActive(snapshot, key, atMs)) return;
		recording.adaptiveActivated = true;
		const window = { activatedAtMs: atMs, expiresAtMs: atMs + fullCaptureDurationMs };
		stats.adaptiveActivations++;
		if (hooks.onQualifyingFailure) {
			hooks.onQualifyingFailure(recording.execution, window);
			return;
		}
		if (!keyIsActive(localActivations, key, atMs)) {
			localActivations.set(key, window.expiresAtMs);
		}
	};

	const storePlan = (plan: PreparedFunctionPlan): PreparedFunctionPlan => {
		plansByRuntimeId[plan.runtimePlanId] = plan;
		return plan;
	};

	const preparePlan = (definition: RuntimeFunctionDefinition): PreparedFunctionPlan => {
		const existing = internedPlans.get(definition.functionId);
		if (existing) return existing;
		const plan = storePlan({
			runtimePlanId: nextRuntimePlanId++,
			definition,
			functionId: definition.functionId,
			excluded: excludesSource(definition),
			estimatedCallBytes: estimatedCallBytesFor(definition.functionId),
			omitCallValues: false,
			metricsDeclaration: functionMetricDeclarationFor(definition.functionId),
		});
		internedPlans.set(definition.functionId, plan);
		return plan;
	};

	const preparedPlansFor = (plans: readonly EncodedFunctionPlan[]): PreparedFunctionPlan[] => {
		const cached = preparedModules.get(plans);
		if (cached) return cached;
		const prepared = plans.map((encoded) => {
			const definition = definitionFromEncodedPlan(encoded);
			const params = paramsForRuntimeFunction(definition.functionId);
			const withParams = params && params.length > 0 ? { ...definition, params } : definition;

			return storePlan({
				runtimePlanId: nextRuntimePlanId++,
				definition: withParams,
				functionId: withParams.functionId,
				excluded: excludesSource(withParams),
				estimatedCallBytes: estimatedCallBytesFor(withParams.functionId),
				omitCallValues: encodedPlanOmitsCallValues(encoded),
				metricsDeclaration: functionMetricDeclarationFor(withParams.functionId),
			});
		});
		preparedModules.set(plans, prepared);
		return prepared;
	};

	const eventsHaveOmittedValues = (events: RuntimeExecutionEvent[]): boolean => {
		for (const event of events) {
			if (event.type === 'function_enter') {
				if (
					event.argsOmitted ||
					(event.args ?? []).some((arg) => rasputinTagKind(arg) === 'omitted')
				) {
					return true;
				}
			}
			if (event.type === 'function_exit' && rasputinTagKind(event.returnValue) === 'omitted') {
				return true;
			}
		}
		return false;
	};

	const resolveCaptureProfile = (
		recording: ActiveExecution,
		events: RuntimeExecutionEvent[],
		truncated: ExecutionState['truncated'],
		capture: ExecutionState['capture'],
		includeSessionId?: string,
	): RuntimeCaptureProfile => {
		const source = recording.sawAutomatic
			? 'automatic'
			: recording.sawManual
				? 'manual'
				: 'scope-only';
		if (source === 'scope-only') {
			return {
				source,
				functionBoundaries: 'none',
				functionValues: 'none',
				timings: 'none',
			};
		}
		if (recording.evicted || capture?.completeness === 'unavailable') {
			return {
				source,
				functionBoundaries: 'none',
				functionValues: 'none',
				timings: 'none',
			};
		}
		if (recording.budgetExpired || capture?.reason === 'long_lived_execution_budget') {
			return {
				source,
				functionBoundaries: events.length > 0 ? 'partial' : 'none',
				functionValues: events.length > 0 ? 'selective' : 'none',
				timings: events.length > 0 ? 'partial' : 'none',
			};
		}
		if (capture?.reason === 'plan_disabled_after_attribution_invariant') {
			return {
				source,
				functionBoundaries: events.length > 0 ? 'partial' : 'none',
				functionValues: eventsHaveOmittedValues(events)
					? 'selective'
					: events.length > 0
						? 'full'
						: 'none',
				timings: events.length > 0 ? 'partial' : 'none',
			};
		}
		const droppedEvents = Boolean(truncated?.eventsDropped || capture?.eventsDropped);
		const evidence = retainedTimingsCoverage(events);
		const includeValues = recording.captureValues || includeSessionId !== undefined;
		return {
			source,
			functionBoundaries: droppedEvents ? 'partial' : 'full',
			functionValues: includeValues
				? eventsHaveOmittedValues(events)
					? 'selective'
					: 'full'
				: 'none',
			timings: droppedEvents && evidence === 'full' ? 'partial' : evidence,
		};
	};

	const stateFrom = (
		recording: ActiveExecution,
		endedAtNs = process.hrtime.bigint(),
		includeSessionId?: string,
	): ExecutionState => {
		const recorderStartedAtNs = process.hrtime.bigint();
		let events: RuntimeExecutionEvent[] = [];
		let functions: RuntimeFunctionDefinition[] = [];
		let truncated: ExecutionState['truncated'];
		let capture: ExecutionState['capture'];

		if (recording.cachedState && includeSessionId === undefined) {
			events = recording.cachedState.events;
			functions = recording.cachedState.functions;
			truncated = recording.cachedState.truncated;
			capture = recording.cachedState.capture;
		} else {
			if (recording.journal) {
				const materialized = recording.journal.materialize(plansByRuntimeId, recording.startedAtNs);
				events = encodeEventValues(recording, materialized.events, includeSessionId);
				if (recording.lateCapturedCallIds && recording.lateCapturedCallIds.size > 0) {
					events = events.map((event) =>
						event.type === 'function_enter' && recording.lateCapturedCallIds?.has(event.callId)
							? { ...event, capturedAt: 'throw' as const }
							: event,
					);
				}
				if (includeSessionId === undefined) {
					functions = materialized.functions;
				} else {
					const usedIds = new Set<string>();
					for (const event of events) {
						if (event.type === 'function_enter' || event.type === 'function_calls_suppressed') {
							usedIds.add(event.functionId);
						}
					}
					functions = materialized.functions.filter((definition) =>
						usedIds.has(definition.functionId),
					);
				}
				truncated =
					recording.journal.dropped > 0 ? { eventsDropped: recording.journal.dropped } : undefined;
			}
			if (recording.budgetExpired) {
				capture = {
					completeness: 'partial',
					reason: 'long_lived_execution_budget',
					valuesDropped: recording.memory.valuesDropped,
					eventsDropped: recording.memory.eventsDropped,
				};
			} else if (recording.disabledPlanEncountered) {
				capture = {
					completeness: 'partial',
					reason: 'plan_disabled_after_attribution_invariant',
					valuesDropped: recording.memory.valuesDropped,
					eventsDropped: recording.memory.eventsDropped,
				};
			} else if (recording.memory.underPressure) {
				capture = {
					completeness: 'partial',
					reason: 'process_memory_budget',
					valuesDropped: recording.memory.valuesDropped,
					eventsDropped: recording.memory.eventsDropped,
				};
			}
			if (
				includeSessionId === undefined &&
				recording.finished &&
				recording.inFlightCalls === 0 &&
				recording.journal
			) {
				recording.cachedState = { events, functions, truncated, capture };
				journalPool.release(recording.journal);
				recording.journal = undefined;
			}
		}

		const captureProfile = resolveCaptureProfile(
			recording,
			events,
			truncated,
			capture,
			includeSessionId,
		);
		const fullyTimed = eventsAreFullyTimed(events);
		const state: ExecutionState = {
			version: 4,
			captureProfile,
			executionId: recording.executionId,
			startedAt: new Date(recording.startedAtMs).toISOString(),
			durationMs: elapsedMs(recording.startedAtNs, endedAtNs),
			recorder: { inlineWallTimeMs: 0 },
			execution: {
				...recording.execution,
				...(recording.execution.request ? { request: { ...recording.execution.request } } : {}),
			},
			functions: functions.slice(),
			events: fullyTimed ? asFullyTimedEvents(events) : events.slice(),
			...(fullyTimed || !durationSampler ? {} : { durationSampling: { policy: 'progressive' } }),
			...(truncated ? { truncated: { ...truncated } } : {}),
			...(capture ? { capture: { ...capture } } : {}),
			...(includeSessionId === undefined
				? recording.inputSnapshot && Object.hasOwn(recording.inputSnapshot, 'ordinary')
					? { input: serializer.encode(recording.inputSnapshot.ordinary) }
					: {}
				: recording.inputSnapshot?.sessionId === includeSessionId &&
						Object.hasOwn(recording.inputSnapshot, 'sessionValue')
					? {
							input: (recording.serializer ?? serializer).encode(
								recording.inputSnapshot.sessionValue,
							),
						}
					: {}),
		};
		if (phaseTimingEnabled)
			addPhase('materializeNs', process.hrtime.bigint() - recorderStartedAtNs);
		const sizeBudgetStartedAtNs = process.hrtime.bigint();
		addRecorderTime(recording, sizeBudgetStartedAtNs - recorderStartedAtNs);
		state.recorder = {
			inlineWallTimeMs: roundedMilliseconds(recording.inlineRecorderTimeNs),
		};
		const boundedState = enforceRuntimeStateSizeBudget(state);
		addRecorderTime(recording, process.hrtime.bigint() - sizeBudgetStartedAtNs);
		boundedState.recorder = {
			inlineWallTimeMs: roundedMilliseconds(recording.inlineRecorderTimeNs),
		};
		// Ordinary states need one size check. A state that was changed gets one final settlement pass
		// because updating recorder timing can alter its compact JSON size by a few bytes.
		return boundedState.truncated?.size
			? enforceRuntimeStateSizeBudget(boundedState)
			: boundedState;
	};

	const forgetDiscardedRecording = (recording: ActiveExecution) => {
		if (recording.hasError || recording.retainedForError) return;
		recordingsById.delete(recording.executionId);
	};

	const discardSuccessfulEvidence = (recording: ActiveExecution) => {
		if (recording.evidenceDiscarded) return;
		recording.evidenceDiscarded = true;
		recording.cachedState = undefined;
		recording.repeatedCalls = undefined;
		recording.lateCapturedCallIds = undefined;
		recording.inputSnapshot = undefined;
		recording.capturedErrors = new WeakMap();
		if (recording.journal) {
			journalPool.release(recording.journal);
			recording.journal = undefined;
		}
		recordingsById.delete(recording.executionId);
	};

	const mintOccurrence = (
		recording: ActiveExecution,
		provenance: ObservationProvenance,
	): ErrorObservation =>
		mintErrorObservation({
			owner,
			ownerGeneration,
			recordingId: recording.executionId,
			recordingGeneration: recording.storageGeneration,
			occurrenceId: ++occurrenceCounter,
			provenance,
		});

	const dropOldestEvictedRecording = () => {
		while (evictedRecordingIds.length > maxRetainedErrorRecordings) {
			const oldId = evictedRecordingIds.shift();
			if (!oldId) continue;
			const old = recordingsById.get(oldId);
			if (old?.evicted) recordingsById.delete(oldId);
		}
	};

	const evictRetainedRecording = (recording: ActiveExecution) => {
		const eventCount = recording.cachedState?.events.length ?? recording.journal?.eventCount ?? 0;
		const dropped =
			(recording.cachedState?.truncated?.eventsDropped ?? recording.journal?.dropped ?? 0) +
			eventCount;
		try {
			memoryBudget.release(recording.memory);
		} catch {
			// Releasing a stale memory budget must not affect the current call.
		}
		if (recording.journal) {
			journalPool.release(recording.journal);
			recording.journal = undefined;
		}
		recording.evicted = true;
		recording.inputSnapshot = undefined;
		detachLiveRecording(recording);
		recording.cachedState = {
			events: [],
			functions: [],
			truncated: { eventsDropped: Math.max(1, dropped) },
			capture: {
				completeness: 'unavailable',
				reason: 'retained_state_evicted',
				valuesDropped: 0,
				eventsDropped: Math.max(1, dropped),
			},
		};
		evictedRecordingIds.push(recording.executionId);
		dropOldestEvictedRecording();
	};

	const trimFinishedRetainedRecordings = (keep: ActiveExecution) => {
		while (retainedErrorRecordings.length > maxRetainedErrorRecordings) {
			const evictIndex = retainedErrorRecordings.findIndex(
				(candidate) => candidate !== keep && candidate.finished,
			);
			if (evictIndex < 0) break;
			const [evicted] = retainedErrorRecordings.splice(evictIndex, 1);
			if (evicted) evictRetainedRecording(evicted);
		}
	};

	const retainErrorRecording = (recording: ActiveExecution) => {
		if (recording.retainedForError) return;
		recording.retainedForError = true;
		retainedErrorRecordings.push(recording);
		trimFinishedRetainedRecordings(recording);
	};

	const detachLiveRecording = (recording: ActiveExecution) => {
		const index = liveRecordings.indexOf(recording);
		if (index >= 0) liveRecordings.splice(index, 1);
	};

	const expireLongLivedRecording = (recording: ActiveExecution, nowNs: bigint) => {
		if (recording.evicted || recording.budgetExpired) return;
		recording.budgetExpired = true;
		recording.memory.underPressure = true;
		const journalEvents = recording.journal?.eventCount ?? 0;
		const cachedEvents = recording.cachedState?.events.length ?? 0;
		const eventsDropped = Math.max(
			1,
			recording.memory.eventsDropped + journalEvents + cachedEvents,
		);
		try {
			memoryBudget.release(recording.memory);
		} catch {
			// Releasing a stale memory budget must not affect the current call.
		}
		if (recording.journal) {
			journalPool.release(recording.journal);
			recording.journal = undefined;
		}
		recording.inputSnapshot = undefined;
		recording.cachedState = {
			events: [],
			functions: [],
			truncated: { eventsDropped },
			capture: {
				completeness: 'partial',
				reason: 'long_lived_execution_budget',
				valuesDropped: recording.memory.valuesDropped,
				eventsDropped,
			},
		};
		if (!recording.finished) {
			recording.finished = true;
			stats.activeExecutions = Math.max(0, stats.activeExecutions - 1);
			recording.finishedAtNs = nowNs;
			if (!recording.hasError) {
				stats.successfulExecutionsDiscarded++;
			}
		}
		detachLiveRecording(recording);
		// finish() returns once this has set finished, so it cannot drop the map entry.
		// A later error can still retain the recording; a success cannot.
		if (!recording.hasError && !recording.retainedForError) {
			recording.repeatedCalls = undefined;
			recording.lateCapturedCallIds = undefined;
			recordingsById.delete(recording.executionId);
		}
	};

	const sweepLongLivedExecutions = (nowNs: bigint) => {
		if (nowNs - lastSweepNs < sweepIntervalNs && liveRecordings.length < 256) return;
		lastSweepNs = nowNs;
		for (let index = liveRecordings.length - 1; index >= 0; index--) {
			const recording = liveRecordings[index];
			if (!recording) continue;
			if (recording.evicted || recording.memory.released || recording.budgetExpired) {
				liveRecordings.splice(index, 1);
				continue;
			}
			const holdNs =
				recording.sessionHoldNs !== undefined && recording.sessionHoldNs > maxExecutionHoldNs
					? recording.sessionHoldNs
					: maxExecutionHoldNs;
			if (nowNs - recording.startedAtNs < holdNs) continue;
			try {
				expireLongLivedRecording(recording, nowNs);
			} catch {
				// Releasing a stale memory budget must not affect the current call.
			}
		}
	};

	const retainFailure = (recording: ActiveExecution) => {
		if (recording.evidenceDiscarded) return;
		if (!recording.hasError) {
			recording.hasError = true;
			stats.errorSnapshots++;
			if (recording.memory.underPressure && !recording.partialSnapshotCounted) {
				recording.partialSnapshotCounted = true;
				stats.partialErrorSnapshots++;
			}
		}
		if (recording.budgetExpired) {
			const eventsDropped = Math.max(
				1,
				recording.cachedState?.capture?.eventsDropped ??
					recording.cachedState?.truncated?.eventsDropped ??
					recording.memory.eventsDropped,
			);
			recording.cachedState = {
				events: [],
				functions: [],
				truncated: { eventsDropped },
				capture: {
					completeness: 'unavailable',
					reason: 'long_lived_execution_budget',
					valuesDropped: recording.memory.valuesDropped,
					eventsDropped,
				},
			};
		}
		retainErrorRecording(recording);
		recordingsById.set(recording.executionId, recording);
	};

	const observeFailure = (
		recording: ActiveExecution,
		provenance: ObservationProvenance,
	): ErrorObservation => {
		if (!recording.evidenceDiscarded) {
			retainFailure(recording);
			maybeActivateAdaptive(recording);
		}
		return mintOccurrence(recording, provenance);
	};

	const stateForObservation = (observation: ErrorObservation): ExecutionState | undefined => {
		const binding = bindingForObservation(observation);
		if (!binding) return undefined;
		if (binding.owner !== owner || binding.ownerGeneration !== ownerGeneration) return undefined;
		const recording = recordingsById.get(binding.recordingId);
		if (
			!recording ||
			recording.evidenceDiscarded ||
			recording.storageGeneration !== binding.recordingGeneration
		) {
			return undefined;
		}
		return stateFrom(recording, recording.finishedAtNs);
	};

	const countDroppedEvents = (recording: ActiveExecution, droppedBefore: number) => {
		const dropped = recording.journal?.dropped ?? droppedBefore;
		stats.truncatedEvents += dropped - droppedBefore;
	};

	const appendSuppressedPlaceholder = (recording: ActiveExecution, group: CompactSuppression) => {
		if (!recording.journal) return;
		if (!memoryBudget.reserveStandaloneEvent(recording.memory)) return;
		const droppedBefore = recording.journal.dropped;
		recording.journal.appendSuppressed(group);
		countDroppedEvents(recording, droppedBefore);
	};

	const repeatedCallGroup = (
		recording: ActiveExecution,
		plan: PreparedFunctionPlan,
		parentCallId: number | undefined,
	): RepeatedCallGroup => {
		let slots = recording.repeatedCalls;
		if (!slots) {
			slots = new Map();
			recording.repeatedCalls = slots;
		}
		let slot = slots.get(plan.runtimePlanId);
		if (!slot) {
			slot = {};
			slots.set(plan.runtimePlanId, slot);
		}
		if (parentCallId === undefined) {
			if (!slot.root) slot.root = newRepeatedGroup(plan);
			return slot.root;
		}
		if (slot.lastParentGroup && slot.lastParentCallId === parentCallId) {
			return slot.lastParentGroup;
		}
		if (!slot.byParent) slot.byParent = new Map();
		let group = slot.byParent.get(parentCallId);
		if (!group) {
			group = newRepeatedGroup(plan);
			slot.byParent.set(parentCallId, group);
		}
		slot.lastParentCallId = parentCallId;
		slot.lastParentGroup = group;
		return group;
	};

	const serializedError = (recording: ActiveExecution, error: unknown, callId: number) => {
		const key =
			(typeof error === 'object' || typeof error === 'function') && error !== null
				? error
				: undefined;
		const referencedCallId = key ? recording.capturedErrors.get(key) : undefined;
		if (referencedCallId !== undefined) {
			return {
				value: { __rasputin_type: 'ErrorReference', callId: referencedCallId },
				commit: () => {},
			};
		}
		return {
			// Keep the bounded thrown value even after surrounding capture degrades. A partial
			// snapshot without the exception itself would not be useful for investigation.
			value: (() => {
				try {
					return freezeAndCount(error).value;
				} catch {
					return { __rasputin_type: 'unserializable' };
				}
			})(),
			commit: () => {
				if (key) recording.capturedErrors.set(key, callId);
			},
		};
	};

	const captureCompletedThrow = (
		recording: ActiveExecution,
		plan: PreparedFunctionPlan,
		parentCallId: number | undefined,
		startedAtNs: bigint,
		error: unknown,
		timed: boolean,
		capturedArgs: unknown,
		completedAtNs?: bigint,
	) => {
		if (!recording.journal) {
			return;
		}
		if (!memoryBudget.reserveCall(recording.memory, plan.estimatedCallBytes)) {
			return;
		}

		const callId = ++recording.nextCallId;
		const capturedError = serializedError(recording, error, callId);
		const recordedArgs = capturedArgs;
		const endedAtNs = timed ? completedAtNs : undefined;
		const droppedBefore = recording.journal.dropped;
		const retained = recording.journal.forceCompletedCall(
			plan.runtimePlanId,
			callId,
			parentCallId,
			timed && endedAtNs !== undefined ? startedAtNs - recording.startedAtNs : TIMING_UNAVAILABLE,
			recordedArgs,
			KIND_THROW,
			timed && endedAtNs !== undefined ? endedAtNs - recording.startedAtNs : TIMING_UNAVAILABLE,
			timed && endedAtNs !== undefined ? endedAtNs - startedAtNs : TIMING_UNAVAILABLE,
			capturedError.value,
		);
		if (retained) {
			recording.lateCapturedCallIds ??= new Set();
			recording.lateCapturedCallIds.add(callId);
			stats.functionCallsCaptured++;
			capturedError.commit();
		}
		countDroppedEvents(recording, droppedBefore);
	};

	const recordSuppressedCall = (
		recording: ActiveExecution,
		group: RepeatedCallGroup,
		parentCallId: number | undefined,
		startedAtNs: bigint,
		endedAtNs: bigint,
		timed: boolean,
	) => {
		stats.repeatedCallsSuppressed++;
		if (!group.suppressed) {
			group.suppressed = newSuppression(group, parentCallId, startedAtNs, endedAtNs, timed);
			appendSuppressedPlaceholder(recording, group.suppressed);
			return;
		}

		const suppressed = group.suppressed;
		suppressed.count++;
		if (timed) {
			suppressed.lastTimestampNs = endedAtNs;
			suppressed.lastTimed = true;
			suppressed.sampledDurationCount++;
			suppressed.sampledDurationNs += endedAtNs - startedAtNs;
		} else {
			suppressed.lastTimed = false;
		}
		if (suppressed.retainedIndex < 0) {
			appendSuppressedPlaceholder(recording, suppressed);
		}
	};

	const addSuppressedDuration = (
		suppressed: CompactSuppression,
		startedAtNs: bigint,
		endedAtNs: bigint,
	) => {
		if (!suppressed.firstTimed) {
			suppressed.firstTimestampNs = startedAtNs;
			suppressed.firstTimed = true;
		}
		suppressed.lastTimestampNs = endedAtNs;
		suppressed.lastTimed = true;
		suppressed.sampledDurationCount++;
		suppressed.sampledDurationNs += endedAtNs - startedAtNs;
	};

	const releaseJournalIfIdle = (recording: ActiveExecution) => {
		if (!recording.finished || recording.hasError || recording.inFlightCalls > 0) return;
		if (!recording.journal) return;
		journalPool.release(recording.journal);
		recording.journal = undefined;
	};

	const acquireJournal = (recording: ActiveExecution): ExecutionJournal | undefined => {
		if (recording.journal) return recording.journal;
		try {
			const journal = journalPool.acquire();
			if (!memoryBudget.reserveStorage(recording.memory, journal.allocatedBytes)) {
				journalPool.release(journal);
				return undefined;
			}
			journal.onGrow = (deltaBytes) => memoryBudget.reserveStorage(recording.memory, deltaBytes);
			recording.journal = journal;
			return journal;
		} catch {
			return undefined;
		}
	};

	const enqueueSessionRecording = (recording: ActiveExecution) => {
		if (recording.sessionRecordingEnqueued || !recording.sessionId) {
			return;
		}
		recording.sessionRecordingEnqueued = true;
		try {
			hooks.onSessionRecording?.({
				sessionId: recording.sessionId,
				executionId: recording.executionId,
				outcome: recording.hasError || recording.runFailed ? 'error' : 'success',
				runtimeState: stateFrom(recording, undefined, recording.sessionId),
				redactKeys: recording.sessionRedactKeys,
			});
		} catch {
			// Session upload is recorder bookkeeping.
		}
	};

	const settleInFlight = (recording: ActiveExecution) => {
		if (recording.inFlightCalls > 0) recording.inFlightCalls--;
		releaseWhenIdle(recording);
	};

	const releaseWhenIdle = (recording: ActiveExecution) => {
		try {
			if (!recording.finished || recording.inFlightCalls > 0) return;
			memoryBudget.release(recording.memory);
			if (recording.retainSuccess && !recording.sessionRecordingEnqueued) {
				enqueueSessionRecording(recording);
			}
			if (!recording.hasError && !recording.retainedForError) {
				discardSuccessfulEvidence(recording);
				return;
			}
			releaseJournalIfIdle(recording);
			forgetDiscardedRecording(recording);
		} catch {
			// Cleanup failures must not replace an application's result or thrown error.
		}
	};

	const finish = (store: ExecutionStore, metadata?: Partial<ExecutionMetadata>) => {
		try {
			const { recording } = store;
			if (recording.finished) {
				if (!recording.hasError && !recording.retainedForError) {
					discardSuccessfulEvidence(recording);
				}
				return;
			}
			const recorderStartedAtNs = process.hrtime.bigint();
			if (metadata) {
				mergeExecutionMetadata(recording.execution, metadata);
				applyExecutionIdentity(recording);
			}
			recording.finished = true;
			reserveSession(recording);
			if (executionMetrics && recording.executionMetrics) {
				const executionKey = executionTypeKey(recording.execution);
				executionMetrics.finishExecution(recording.executionMetrics, {
					key: executionKey,
					failed: executionOutcomeFailed({
						hasError: recording.hasError,
						runFailed: recording.runFailed === true,
						status: recording.execution.request?.status,
					}),
					measure: planExecutionDuration(durationSampler, executionKey).selected,
					startedNs: recording.startedAtNs,
					endedNs: recorderStartedAtNs,
				});
			}
			stats.activeExecutions = Math.max(0, stats.activeExecutions - 1);
			if (recording.runFailed && !recording.hasError) {
				retainFailure(recording);
				maybeActivateAdaptive(recording);
			}
			if (!recording.hasError && !recording.retainSuccess) {
				stats.successfulExecutionsDiscarded++;
			}
			recording.finishedAtNs = process.hrtime.bigint();
			addRecorderTime(recording, recording.finishedAtNs - recorderStartedAtNs);
			recordInlineTiming(recording);
			releaseWhenIdle(recording);
			if (recording.inFlightCalls === 0) detachLiveRecording(recording);
		} catch {
			// Scope finish is recorder bookkeeping.
		}
	};

	const runStore = function __rasputinHandleRun__<T>(store: ExecutionStore, callback: () => T): T {
		if (!phaseTimingEnabled) return storage.run(store, callback);
		const alsStartedAtNs = process.hrtime.bigint();
		return storage.run(store, function __rasputinHandleRun__() {
			addPhase('alsNs', process.hrtime.bigint() - alsStartedAtNs);
			return callback();
		});
	};

	const createScope: ExecutionRuntime['createScope'] = (metadata) => {
		try {
			const recorderStartedAtNs = process.hrtime.bigint();
			sweepLongLivedExecutions(recorderStartedAtNs);
			const startedAtMs = nowMs();
			const livePolicy = policySnapshotFor();
			const execution = {
				...metadata,
				...(metadata.request ? { request: { ...metadata.request } } : {}),
			};
			const initialKey = executionTypeKey(execution);
			const identityComplete = initialKey !== undefined;
			const captureValues = captureValuesFor(execution, livePolicy, startedAtMs);
			const policySnapshot =
				adaptiveEnabled && !identityComplete ? new Map(livePolicy) : EMPTY_POLICY_SNAPSHOT;
			const liveSessions = hooks.sessionCaptureSnapshot?.() ?? EMPTY_SESSION_SNAPSHOT;
			const sessionCaptureSnapshot = identityComplete
				? EMPTY_SESSION_SNAPSHOT
				: new Map(liveSessions);
			if (adaptiveEnabled) {
				if (captureValues) stats.adaptiveFullExecutions++;
				else stats.adaptiveLightExecutions++;
			}
			const recording: ActiveExecution = {
				executionId: `${Date.now()}-${process.pid}-${++executionCounter}`,
				storageGeneration: ++storageClock,
				startedAtMs,
				startedAtNs: recorderStartedAtNs,
				inlineRecorderTimeNs: 0n,
				execution,
				journal: undefined,
				capturedErrors: new WeakMap(),
				nextCallId: 0,
				inFlightCalls: 0,
				finished: false,
				hasError: false,
				memory: memoryBudget.startExecution(),
				partialSnapshotCounted: false,
				sawAutomatic: false,
				sawManual: false,
				captureValues,
				policySnapshot,
				resolvedExecutionKey: initialKey,
				sessionCaptureSnapshot,
			};
			if (identityComplete) tryAdmitLiveSession(recording);
			if (executionMetrics) {
				recording.executionMetrics = executionMetrics.createState();
				if (execution.kind !== 'http') {
					executionMetrics.bindIdentity(recording.executionMetrics, initialKey);
				}
			}
			stats.activeExecutions++;
			stats.peakActiveExecutions = Math.max(stats.peakActiveExecutions, stats.activeExecutions);
			liveRecordings.push(recording);
			recordingsById.set(recording.executionId, recording);
			addRecorderTime(recording, process.hrtime.bigint() - recorderStartedAtNs);
			const store: ExecutionStore = { recording };
			return {
				run: function __rasputinHandleRun__<T>(callback: () => T): T {
					let startedCallback = false;
					try {
						const runStartedAtNs = process.hrtime.bigint();
						return runStore(store, function __rasputinHandleRun__() {
							startedCallback = true;
							addRecorderTime(recording, process.hrtime.bigint() - runStartedAtNs);
							try {
								return callback();
							} catch (error) {
								recording.runFailed = true;
								if (recording.budgetExpired || recording.evicted) {
									retainFailure(recording);
								}
								throw error;
							}
						});
					} catch (error) {
						if (startedCallback) throw error;
						return callback();
					}
				},
				observeError: (_error) => {
					try {
						return observeFailure(recording, 'scope-observe');
					} catch {
						return inertErrorObservation();
					}
				},
				getErrorState: (observation) => {
					try {
						const getStateStartedAtNs = process.hrtime.bigint();
						const state = stateForObservation(observation);
						addRecorderTime(recording, process.hrtime.bigint() - getStateStartedAtNs);
						return state;
					} catch {
						return undefined;
					}
				},
				finish: (finishMetadata) => finish(store, finishMetadata),
				mergeMetadata: (nextMetadata) => {
					try {
						mergeExecutionMetadata(recording.execution, nextMetadata);
						applyExecutionIdentity(recording);
						if (
							executionMetrics &&
							recording.executionMetrics &&
							recording.execution.kind !== 'http'
						) {
							executionMetrics.bindIdentity(
								recording.executionMetrics,
								executionTypeKey(recording.execution),
							);
						}
					} catch {
						// Label completion cannot affect the host request.
					}
				},
				captureInput: (value) => {
					try {
						if (
							recording.inputSnapshot ||
							recording.evidenceDiscarded ||
							recording.evicted ||
							recording.budgetExpired
						) {
							return;
						}
						const ordinary = captureValue(recording, value, serializer);
						if (!recording.sessionId) {
							recording.inputSnapshot = { ordinary };
							return;
						}
						const sessionSerializer = recording.serializer ?? serializer;
						recording.inputSnapshot = {
							ordinary,
							sessionId: recording.sessionId,
							sessionValue:
								sessionSerializer === serializer
									? ordinary
									: captureValue(recording, value, sessionSerializer),
						};
					} catch {
						// Input capture cannot affect the host request or job.
					}
				},
			};
		} catch {
			return noOpExecution.createScope(metadata);
		}
	};

	const getErrorState: ExecutionRuntime['getErrorState'] = (observation) => {
		try {
			return stateForObservation(observation);
		} catch {
			return undefined;
		}
	};

	type SharedCallClock = {
		start?: bigint;
		end?: bigint;
		timed: boolean;
		selected: boolean;
		applyEnd?: (endedNs: bigint | undefined) => void;
	};

	const runPreparedFunctionFromStore = function __rasputinHandleRun__<T>(
		store: ExecutionStore | undefined,
		plan: PreparedFunctionPlan,
		args: ArrayLike<unknown>,
		callback: () => T,
		omitValues?: boolean,
	): T {
		const duration = plan.excluded
			? { selected: false, measure: false }
			: store
				? planInvocationDuration(store.recording, plan, store.currentFunctionId)
				: { selected: false, measure: false };
		const startedNs = duration.measure ? tryCallClock() : undefined;
		const functionHandle =
			functionMetrics && !plan.excluded ? internPreparedMetrics(functionMetrics, plan) : undefined;
		const executionHandle =
			functionHandle !== undefined && store
				? metricsExecutionHandleFor(store.recording)
				: undefined;
		const metricsStart = startMetricsCall(functionMetrics, functionHandle, executionHandle, {
			measure: duration.selected,
			...(duration.selected ? { startedNs } : {}),
		});
		const sharedClock: SharedCallClock = {
			start: startedNs,
			timed: startedNs !== undefined,
			selected: duration.selected,
		};
		const applyRecorderEnd = (endedNs: bigint | undefined) => {
			if (endedNs === undefined) return;
			sharedClock.end = endedNs;
			sharedClock.applyEnd?.(endedNs);
		};
		const settle = (value: unknown, failed: boolean) => {
			const pending = !failed && value instanceof Promise;
			if (!pending && sharedClock.timed && sharedClock.end === undefined) {
				sharedClock.end = tryCallClock();
			}
			if (
				!functionMetrics ||
				!metricsStart ||
				functionHandle === undefined ||
				executionHandle === undefined
			) {
				// Attaching Promise handlers here would swallow unhandledRejection and can throw on .then.
				return;
			}
			const timing = sharedClock.selected
				? { startedNs: sharedClock.start, endedNs: sharedClock.end }
				: undefined;
			if (failed) {
				finishMetricsCall(functionMetrics, functionHandle, executionHandle, true, timing);
				return;
			}
			completeMetricsResult(
				functionMetrics,
				functionHandle,
				executionHandle,
				value,
				timing,
				(endedNs) => {
					if (endedNs !== undefined) {
						applyRecorderEnd(endedNs);
						return;
					}
					if (!sharedClock.selected && sharedClock.timed) {
						applyRecorderEnd(tryCallClock());
					}
				},
			);
		};

		let startedCallback = false;
		try {
			const result = runPreparedFunctionFromStoreInner(
				store,
				plan,
				args,
				function __rasputinHandleRun__() {
					startedCallback = true;
					return callback();
				},
				omitValues,
				sharedClock,
			);
			settle(result, false);
			return result;
		} catch (error) {
			if (startedCallback) {
				settle(error, true);
				throw error;
			}
			const result = callback();
			settle(result, false);
			return result;
		}
	};

	const runPreparedFunctionFromStoreInner = function __rasputinHandleRun__<T>(
		store: ExecutionStore | undefined,
		plan: PreparedFunctionPlan,
		args: ArrayLike<unknown>,
		callback: () => T,
		omitValues: boolean | undefined,
		sharedClock: SharedCallClock,
	): T {
		const omitCallValues = omitValues === true || plan.omitCallValues;
		if (!store) return callback();
		if (plan.disabled) {
			noteDisabledPlan(store.recording);
			return callback();
		}
		if (store.recording.finished) {
			try {
				return callback();
			} catch (error) {
				if (store.recording.budgetExpired || store.recording.evicted) {
					retainFailure(store.recording);
				}
				throw error;
			}
		}
		stats.functionCallsObserved++;
		const recorderStartedAtNs = process.hrtime.bigint();
		if (skipCapture(store, plan)) {
			stats.functionCallsExcluded++;
			return runStore(
				{ ...store, suppressCapture: true, sessionSuppressCapture: true },
				function __rasputinHandleRun__() {
					addRecorderTime(store.recording, process.hrtime.bigint() - recorderStartedAtNs);
					return callback();
				},
			);
		}

		const recording = store.recording;
		recording.inFlightCalls++;
		const parentCallId = store.currentCallId;
		const group = repeatedCallGroup(recording, plan, parentCallId);
		group.observedCalls++;
		const journal = acquireJournal(recording);
		try {
			if (group.observedCalls === 1) journal?.notePlan(plan.runtimePlanId);
		} catch {
			// Journal metadata must not prevent the application callback from running.
		}

		const timed = sharedClock.timed;
		const startedAtNs = sharedClock.start ?? 0n;
		const sessionExcluded = sessionExcludedFor(store, plan);
		const policy = capturePolicyFor(recording, store, plan, group.observedCalls);
		if (group.observedCalls > capturedCallLimitFor(recording)) {
			try {
				const result = runStore(
					sessionBodyStore(samplingStore(store, plan.functionId), sessionExcluded),
					function __rasputinHandleRun__() {
						return callback();
					},
				);

				if (result instanceof Promise) {
					// Count the call now. Duration is filled in only from a later safe settlement.
					recordSuppressedCall(recording, group, parentCallId, startedAtNs, 0n, false);
					if (timed) {
						const suppressed = group.suppressed;
						sharedClock.applyEnd = (endedNs) => {
							if (
								endedNs === undefined ||
								recording.finished ||
								!suppressed ||
								group.suppressed !== suppressed
							) {
								return;
							}
							addSuppressedDuration(suppressed, startedAtNs, endedNs);
						};
					}
				} else {
					const endedAtNs = timed ? tryCallClock() : undefined;
					if (endedAtNs !== undefined) sharedClock.end = endedAtNs;
					recordSuppressedCall(
						recording,
						group,
						parentCallId,
						startedAtNs,
						endedAtNs ?? 0n,
						endedAtNs !== undefined,
					);
				}

				settleInFlight(recording);

				return result;
			} catch (error) {
				if (timed && sharedClock.end === undefined) sharedClock.end = tryCallClock();
				captureCompletedThrow(
					recording,
					plan,
					parentCallId,
					startedAtNs,
					error,
					timed,
					enterPayload(recording, omitCallValues, args, throwPolicyFrom(policy)),
					sharedClock.end,
				);
				settleInFlight(recording);
				throw error;
			}
		}
		if (!journal) {
			memoryBudget.reserveCall(recording.memory, plan.estimatedCallBytes);
			return runStore(
				sessionBodyStore(samplingStore(store, plan.functionId), sessionExcluded),
				function __rasputinHandleRun__() {
					return observeRecordedCallback(
						recording,
						recorderStartedAtNs,
						callback,
						() => settleInFlight(recording),
						(_error) => {
							settleInFlight(recording);
						},
					);
				},
			);
		}

		if (!journal.canStartCall()) {
			const captureSuccess = () => {
				const droppedBefore = recording.journal?.dropped ?? 0;
				recording.journal?.dropCall();
				countDroppedEvents(recording, droppedBefore);
				settleInFlight(recording);
			};
			return runStore(
				sessionBodyStore(samplingStore(store, plan.functionId), sessionExcluded),
				function __rasputinHandleRun__() {
					return observeRecordedCallback(
						recording,
						recorderStartedAtNs,
						callback,
						captureSuccess,
						(error) => {
							if (timed && sharedClock.end === undefined) sharedClock.end = tryCallClock();
							captureCompletedThrow(
								recording,
								plan,
								parentCallId,
								startedAtNs,
								error,
								timed,
								enterPayload(recording, omitCallValues, args, policy),
								sharedClock.end,
							);
							settleInFlight(recording);
						},
					);
				},
			);
		}

		if (!memoryBudget.reserveCall(recording.memory, plan.estimatedCallBytes)) {
			return runStore(
				sessionBodyStore(samplingStore(store, plan.functionId), sessionExcluded),
				function __rasputinHandleRun__() {
					return observeRecordedCallback(
						recording,
						recorderStartedAtNs,
						callback,
						() => settleInFlight(recording),
						(_error) => {
							settleInFlight(recording);
						},
					);
				},
			);
		}

		const callId = ++recording.nextCallId;
		const enterTimestampNs = timed ? startedAtNs - recording.startedAtNs : TIMING_UNAVAILABLE;
		const capturedArgs = enterPayload(recording, omitCallValues, args, policy);
		try {
			journal.startCall(plan.runtimePlanId, callId, parentCallId, enterTimestampNs, capturedArgs);
		} catch {
			journal.dropCall();
			return runStore(
				sessionBodyStore(samplingStore(store, plan.functionId), sessionExcluded),
				function __rasputinHandleRun__() {
					return observeRecordedCallback(
						recording,
						recorderStartedAtNs,
						callback,
						() => settleInFlight(recording),
						(_error) => {
							settleInFlight(recording);
						},
					);
				},
			);
		}
		const callStore = callStoreFor(store, plan.functionId, callId, sessionExcluded);

		return runStore(callStore, function __rasputinHandleRun__() {
			return observeRecordedCallback(
				recording,
				recorderStartedAtNs,
				callback,
				(value) => {
					if (recording.journal) {
						const pending = value instanceof Promise;
						const endedAtNs = timed && !pending ? tryCallClock() : undefined;
						if (endedAtNs !== undefined) sharedClock.end = endedAtNs;
						const returnValue = exitPayload(recording, omitCallValues, value, policy);
						if (endedAtNs !== undefined) {
							recording.journal.finishCall(
								KIND_EXIT,
								callId,
								endedAtNs - recording.startedAtNs,
								endedAtNs - startedAtNs,
								returnValue,
							);
						} else {
							recording.journal.finishCall(
								KIND_EXIT,
								callId,
								TIMING_UNAVAILABLE,
								TIMING_UNAVAILABLE,
								returnValue,
							);
						}
						if (pending && timed) {
							const journal = recording.journal;
							// Keep exit order at Promise return; fill duration only if settlement is observed.
							sharedClock.applyEnd = (endedNs) => {
								if (endedNs === undefined || recording.finished || recording.journal !== journal) {
									return;
								}
								journal.setCallTiming(
									callId,
									endedNs - recording.startedAtNs,
									endedNs - startedAtNs,
								);
							};
						}
						stats.functionCallsCaptured++;
					}
					settleInFlight(recording);
				},
				(error) => {
					if (!recording.journal) {
						settleInFlight(recording);
						return;
					}
					const capturedError = serializedError(recording, error, callId);
					const endedAtNs = timed ? tryCallClock() : undefined;
					if (endedAtNs !== undefined) sharedClock.end = endedAtNs;
					if (endedAtNs !== undefined) {
						recording.journal.finishCall(
							KIND_THROW,
							callId,
							endedAtNs - recording.startedAtNs,
							endedAtNs - startedAtNs,
							capturedError.value,
						);
					} else {
						recording.journal.finishCall(
							KIND_THROW,
							callId,
							TIMING_UNAVAILABLE,
							TIMING_UNAVAILABLE,
							capturedError.value,
						);
					}
					stats.functionCallsCaptured++;
					capturedError.commit();
					settleInFlight(recording);
				},
			);
		});
	};

	const noopHandle = passthroughHandle();

	type CallMode = 'excluded' | 'suppressed' | 'dropped' | 'idle' | 'captured' | 'expired';

	class CallFrame implements PreparedCallHandle {
		declare mode: CallMode;
		declare status: 'open' | 'left' | 'failed';
		declare pendingReturn: unknown;
		declare ended: boolean;
		declare suspended: boolean;
		declare startedAtNs: bigint;
		declare timed: boolean;
		declare callId: number;
		declare recording: ActiveExecution;
		declare plan: PreparedFunctionPlan | undefined;
		declare args: ArrayLike<unknown>;
		declare omitCallValues: boolean;
		declare policy: CallCapturePolicy;
		declare parentCallId: number | undefined;
		declare parentStore: ExecutionStore;
		declare activeStore: ExecutionStore;
		declare group: RepeatedCallGroup | undefined;
		declare captureDroppedThrow: boolean;
		declare callerClaimed: boolean;
		declare previousFunctionId: string | undefined;
		declare completedAtNs: bigint | undefined;
		declare metricsSelected: boolean;
		declare metricsOpen: boolean;
		declare metricsMeasure: boolean;
		declare metricsFailed: boolean;
		declare metricsFunctionHandle: number;
		declare metricsExecutionHandle: number;
		declare metricsStartedNs: bigint | undefined;

		constructor(
			mode: CallMode,
			recording: ActiveExecution,
			parentStore: ExecutionStore,
			activeStore: ExecutionStore,
			plan: PreparedFunctionPlan | undefined,
			args: ArrayLike<unknown>,
			omitCallValues: boolean,
			parentCallId: number | undefined,
			startedAtNs: bigint,
			timed: boolean,
			callId: number,
			group: RepeatedCallGroup | undefined,
			captureDroppedThrow: boolean,
		) {
			this.mode = mode;
			this.status = 'open';
			this.pendingReturn = undefined;
			this.ended = false;
			this.suspended = false;
			this.startedAtNs = startedAtNs;
			this.timed = timed;
			this.callId = callId;
			this.recording = recording;
			this.plan = plan;
			this.args = args;
			this.omitCallValues = omitCallValues;
			this.policy = EMPTY_POLICY;
			this.parentCallId = parentCallId;
			this.activeStore = activeStore;
			this.parentStore = parentStore;
			this.group = group;
			this.captureDroppedThrow = captureDroppedThrow;
			this.callerClaimed = false;
			this.completedAtNs = undefined;
			this.metricsSelected = false;
			this.metricsOpen = false;
			this.metricsMeasure = false;
			this.metricsFailed = false;
			this.metricsFunctionHandle = 0;
			this.metricsExecutionHandle = 0;
			this.metricsStartedNs = undefined;
		}

		claimCaller() {
			if (this.callerClaimed || !trackCallers || !this.plan) return;
			if (this.activeStore !== this.parentStore) return;
			this.previousFunctionId = this.parentStore.currentFunctionId;
			this.parentStore.currentFunctionId = this.plan.functionId;
			this.callerClaimed = true;
		}

		reclaimCaller() {
			if (!trackCallers || !this.plan || this.activeStore !== this.parentStore) return;
			this.parentStore.currentFunctionId = this.plan.functionId;
			this.callerClaimed = true;
		}

		releaseCaller() {
			if (!this.callerClaimed) return;
			this.callerClaimed = false;
			if (this.previousFunctionId === undefined) delete this.parentStore.currentFunctionId;
			else this.parentStore.currentFunctionId = this.previousFunctionId;
		}

		leave(value?: unknown) {
			try {
				if (this.status !== 'failed') {
					this.status = 'left';
					if (this.policy.ordinary || this.policy.sessionValues) this.pendingReturn = value;
				}
				return value;
			} catch {
				return value;
			}
		}

		fail(error: unknown, liveArgs?: ArrayLike<unknown>) {
			try {
				if (this.status === 'failed') return;
				this.status = 'failed';
				this.metricsFailed = true;
				if (this.timed && this.completedAtNs === undefined) {
					this.completedAtNs = tryCallClock();
				}
				if (this.mode === 'captured') writeCapturedThrow(this, error);
				else if (this.mode === 'suppressed' && this.plan) {
					const throwPolicy = throwPolicyFrom(this.policy);
					captureCompletedThrow(
						this.recording,
						this.plan,
						this.parentCallId,
						this.startedAtNs,
						error,
						this.timed,
						throwPolicy.ordinary || throwPolicy.sessionValues
							? enterPayload(
									this.recording,
									this.omitCallValues,
									liveArgs ?? this.args,
									throwPolicy,
								)
							: ARGS_OMITTED,
						this.completedAtNs,
					);
				} else if (this.mode === 'dropped' && this.captureDroppedThrow && this.plan) {
					const throwPolicy = throwPolicyFrom(this.policy);
					captureCompletedThrow(
						this.recording,
						this.plan,
						this.parentCallId,
						this.startedAtNs,
						error,
						this.timed,
						throwPolicy.ordinary || throwPolicy.sessionValues
							? enterPayload(this.recording, this.omitCallValues, this.args, throwPolicy)
							: ARGS_OMITTED,
						this.completedAtNs,
					);
				}
			} catch {
				// Recorder failures must not replace the application's error.
			}
		}

		end() {
			let endedAtNs = this.completedAtNs;
			if (endedAtNs === undefined && this.timed) {
				endedAtNs = tryCallClock();
				this.completedAtNs = endedAtNs;
			}
			if (this.metricsOpen && functionMetrics) {
				this.metricsOpen = false;
				try {
					finishMetricsCall(
						functionMetrics,
						this.metricsFunctionHandle,
						this.metricsExecutionHandle,
						this.metricsFailed,
						this.metricsMeasure
							? { startedNs: this.metricsStartedNs, endedNs: endedAtNs }
							: undefined,
					);
				} catch {
					// A metrics failure must not prevent recorder cleanup or change the result.
				}
			}
			if (this.mode === 'expired') return;
			try {
				if (this.status !== 'failed') {
					if (this.mode === 'captured') {
						writeCapturedExit(
							this,
							this.status === 'left' ? this.pendingReturn : undefined,
							endedAtNs,
						);
					} else if (this.mode === 'suppressed' && this.group) {
						recordSuppressedCall(
							this.recording,
							this.group,
							this.parentCallId,
							this.startedAtNs,
							endedAtNs ?? 0n,
							this.timed && endedAtNs !== undefined,
						);
					} else if (this.mode === 'dropped') {
						const droppedBefore = this.recording.journal?.dropped ?? 0;
						this.recording.journal?.dropCall();
						countDroppedEvents(this.recording, droppedBefore);
					}
				}
			} catch {
				// Recording the exit must not replace the application's result.
			}
			try {
				if (this.ended) return;
				this.ended = true;
				this.releaseCaller();
				if (this.mode !== 'excluded') settleInFlight(this.recording);
				expectStore(this, this.activeStore);
				enterStore(this, this.parentStore);
			} catch {
				// Store restore must not replace the application's result.
			}
		}

		run<T>(callback: () => T): T {
			if (this.mode === 'expired') {
				return runExactlyOnce((invoke) => storage.run(this.activeStore, invoke), callback);
			}
			return runExactlyOnce((invoke) => {
				try {
					enterStore(this, this.parentStore);
				} catch {
					// A failed store restore must not skip the customer body.
				}
				return storage.run(this.activeStore, invoke);
			}, callback);
		}

		suspend(value?: unknown) {
			if (this.mode === 'expired') return value;
			try {
				expectStore(this, this.activeStore);
				this.suspended = true;
				this.releaseCaller();
				enterStore(this, this.parentStore);
				return value;
			} catch {
				return value;
			}
		}

		resume(value?: unknown) {
			if (this.mode === 'expired') return value;
			try {
				if (this.suspended) {
					expectStore(this, this.parentStore);
					this.suspended = false;
					enterStore(this, this.activeStore);
					this.reclaimCaller();
				} else {
					expectStore(this, this.activeStore);
				}
				return value;
			} catch {
				return value;
			}
		}
	}

	const enterStore = (frame: CallFrame, next: ExecutionStore) => {
		if (currentStore() === next) return;
		try {
			storage.enterWith(next);
		} catch {
			if (frame.plan) degradeAttribution(frame.recording, frame.plan);
		}
	};

	const expectStore = (frame: CallFrame, expected: ExecutionStore) => {
		if (currentStore() !== expected && frame.plan) degradeAttribution(frame.recording, frame.plan);
	};

	const writeCapturedExit = (frame: CallFrame, value: unknown, completedAtNs?: bigint) => {
		if (!frame.recording.journal) return;
		const endedAtNs = frame.timed ? completedAtNs : undefined;
		const returnValue = exitPayload(frame.recording, frame.omitCallValues, value, frame.policy);
		if (endedAtNs !== undefined) {
			frame.recording.journal.finishCall(
				KIND_EXIT,
				frame.callId,
				endedAtNs - frame.recording.startedAtNs,
				endedAtNs - frame.startedAtNs,
				returnValue,
			);
		} else {
			frame.recording.journal.finishCall(
				KIND_EXIT,
				frame.callId,
				TIMING_UNAVAILABLE,
				TIMING_UNAVAILABLE,
				returnValue,
			);
		}
		stats.functionCallsCaptured++;
	};

	const writeCapturedThrow = (frame: CallFrame, error: unknown) => {
		if (!frame.recording.journal) return;
		const endedAtNs = frame.timed ? frame.completedAtNs : undefined;
		const capturedError = serializedError(frame.recording, error, frame.callId);
		if (endedAtNs !== undefined) {
			frame.recording.journal.finishCall(
				KIND_THROW,
				frame.callId,
				endedAtNs - frame.recording.startedAtNs,
				endedAtNs - frame.startedAtNs,
				capturedError.value,
			);
		} else {
			frame.recording.journal.finishCall(
				KIND_THROW,
				frame.callId,
				TIMING_UNAVAILABLE,
				TIMING_UNAVAILABLE,
				capturedError.value,
			);
		}
		stats.functionCallsCaptured++;
		capturedError.commit();
	};

	const armCallFrameMetrics = (frame: CallFrame, plan: PreparedFunctionPlan) => {
		if (!functionMetrics || plan.excluded) return;
		const functionHandle = internPreparedMetrics(functionMetrics, plan);
		const executionHandle =
			functionHandle !== undefined ? metricsExecutionHandleFor(frame.recording) : undefined;
		const started = startMetricsCall(
			functionMetrics,
			functionHandle,
			executionHandle,
			frame.metricsSelected
				? { measure: true, startedNs: frame.timed ? frame.startedAtNs : undefined }
				: { measure: false },
		);
		if (!started || functionHandle === undefined) return;
		if (executionHandle === undefined) return;
		frame.metricsOpen = true;
		frame.metricsMeasure = started.measure;
		frame.metricsFunctionHandle = functionHandle;
		frame.metricsExecutionHandle = executionHandle;
		frame.metricsStartedNs = started.startedNs;
	};

	const activateUncaptured = (
		mode: CallMode,
		recording: ActiveExecution,
		parentStore: ExecutionStore,
		plan: PreparedFunctionPlan,
		args: ArrayLike<unknown>,
		omitCallValues: boolean,
		parentCallId: number | undefined,
		startedAtNs: bigint,
		timed: boolean,
		group: RepeatedCallGroup,
		captureDroppedThrow: boolean,
		selected: boolean,
		policy: CallCapturePolicy = EMPTY_POLICY,
		sessionExcluded = false,
	): CallFrame => {
		const activeStore = sessionExcluded
			? {
					...parentStore,
					sessionSuppressCapture: true,
					...(trackCallers ? { currentFunctionId: plan.functionId } : {}),
				}
			: parentStore;
		const frame = new CallFrame(
			mode,
			recording,
			parentStore,
			activeStore,
			plan,
			args,
			omitCallValues,
			parentCallId,
			startedAtNs,
			timed,
			0,
			group,
			captureDroppedThrow,
		);
		frame.metricsSelected = selected;
		frame.policy = policy;
		frame.claimCaller();
		enterStore(frame, activeStore);
		armCallFrameMetrics(frame, plan);
		return frame;
	};

	const enterPreparedFunctionFromStore = (
		store: ExecutionStore | undefined,
		plan: PreparedFunctionPlan,
		args: ArrayLike<unknown>,
		omitValues?: boolean,
	): PreparedCallHandle => {
		if (!store) return noopHandle;
		if (plan.disabled) {
			noteDisabledPlan(store.recording);
			return noopHandle;
		}
		if (store.recording.finished) {
			if (!store.recording.budgetExpired && !store.recording.evicted) return noopHandle;
			const duration = planInvocationDuration(store.recording, plan, store.currentFunctionId);
			const start = invocationStart(duration.measure);
			const expiredStore: ExecutionStore = { recording: store.recording };
			const expired = new CallFrame(
				'expired',
				store.recording,
				expiredStore,
				expiredStore,
				undefined,
				EMPTY_ARGS,
				false,
				undefined,
				start.startedAtNs,
				start.timed,
				0,
				undefined,
				false,
			);
			expired.metricsSelected = duration.selected;
			armCallFrameMetrics(expired, plan);
			return expired;
		}
		stats.functionCallsObserved++;
		const recording = store.recording;
		const omitCallValues = omitValues === true || plan.omitCallValues;
		const parentCallId = store.currentCallId;

		if (skipCapture(store, plan)) {
			stats.functionCallsExcluded++;
			const excludedDuration = plan.excluded
				? { selected: false, measure: false }
				: planInvocationDuration(recording, plan, store.currentFunctionId);
			const start = invocationStart(excludedDuration.measure);

			const excludedStore: ExecutionStore = {
				...store,
				suppressCapture: true,
				sessionSuppressCapture: true,
			};

			const frame = new CallFrame(
				'excluded',
				recording,
				store,
				excludedStore,
				plan,
				EMPTY_ARGS,
				false,
				undefined,
				start.startedAtNs,
				start.timed,
				0,
				undefined,
				false,
			);
			frame.metricsSelected = excludedDuration.selected;
			enterStore(frame, excludedStore);
			armCallFrameMetrics(frame, plan);
			return frame;
		}

		recording.inFlightCalls++;
		const group = repeatedCallGroup(recording, plan, parentCallId);
		group.observedCalls++;
		const journal = acquireJournal(recording);
		try {
			if (group.observedCalls === 1) journal?.notePlan(plan.runtimePlanId);
		} catch {
			// Journal metadata must not prevent the application body from running.
		}

		const duration = planInvocationDuration(recording, plan, store.currentFunctionId);
		const start = invocationStart(duration.measure);
		const timed = start.timed;
		const startedAtNs = start.startedAtNs;
		const parentStore = store;
		const sessionExcluded = sessionExcludedFor(store, plan);
		const policy = capturePolicyFor(recording, store, plan, group.observedCalls);
		const retainedArgs =
			policy.ordinary || policy.sessionValues || recording.captureValues || policy.sessionId
				? args
				: EMPTY_ARGS;

		if (group.observedCalls > capturedCallLimitFor(recording)) {
			return activateUncaptured(
				'suppressed',
				recording,
				parentStore,
				plan,
				retainedArgs,
				omitCallValues,
				parentCallId,
				startedAtNs,
				timed,
				group,
				false,
				duration.selected,
				policy,
				sessionExcluded,
			);
		}

		if (!journal) {
			memoryBudget.reserveCall(recording.memory, plan.estimatedCallBytes);
			return activateUncaptured(
				'idle',
				recording,
				parentStore,
				plan,
				retainedArgs,
				omitCallValues,
				parentCallId,
				startedAtNs,
				timed,
				group,
				false,
				duration.selected,
				policy,
				sessionExcluded,
			);
		}

		if (!journal.canStartCall()) {
			return activateUncaptured(
				'dropped',
				recording,
				parentStore,
				plan,
				retainedArgs,
				omitCallValues,
				parentCallId,
				startedAtNs,
				timed,
				group,
				true,
				duration.selected,
				policy,
				sessionExcluded,
			);
		}

		if (!memoryBudget.reserveCall(recording.memory, plan.estimatedCallBytes)) {
			return activateUncaptured(
				'idle',
				recording,
				parentStore,
				plan,
				retainedArgs,
				omitCallValues,
				parentCallId,
				startedAtNs,
				timed,
				group,
				false,
				duration.selected,
				policy,
				sessionExcluded,
			);
		}

		const callId = ++recording.nextCallId;
		const enterTimestampNs = timed ? startedAtNs - recording.startedAtNs : TIMING_UNAVAILABLE;
		const capturedArgs = enterPayload(recording, omitCallValues, args, policy);
		try {
			journal.startCall(plan.runtimePlanId, callId, parentCallId, enterTimestampNs, capturedArgs);
		} catch {
			journal.dropCall();
			return activateUncaptured(
				'dropped',
				recording,
				parentStore,
				plan,
				retainedArgs,
				omitCallValues,
				parentCallId,
				startedAtNs,
				timed,
				group,
				false,
				duration.selected,
				policy,
				sessionExcluded,
			);
		}

		const callStore = callStoreFor(store, plan.functionId, callId, sessionExcluded);
		const captured = new CallFrame(
			'captured',
			recording,
			parentStore,
			callStore,
			plan,
			retainedArgs,
			omitCallValues,
			parentCallId,
			startedAtNs,
			timed,
			callId,
			group,
			false,
		);
		captured.metricsSelected = duration.selected;
		captured.policy = policy;
		enterStore(captured, callStore);
		armCallFrameMetrics(captured, plan);
		return captured;
	};

	const runPreparedFunction: ExecutionRuntime['runPreparedFunction'] = (
		plan,
		args,
		callback,
		omitValues,
	) => {
		const store = currentStore();
		if (store && !store.recording.finished && !store.recording.sawAutomatic) {
			store.recording.sawAutomatic = true;
		}
		return runPreparedFunctionFromStore(store, plan, args, callback, omitValues);
	};

	const enterPreparedFunction: ExecutionRuntime['enterPreparedFunction'] = (
		plan,
		args,
		omitValues,
	) => {
		try {
			const store = currentStore();
			if (store && !store.recording.finished && !store.recording.sawAutomatic) {
				store.recording.sawAutomatic = true;
			}
			return enterPreparedFunctionFromStore(store, plan, args, omitValues);
		} catch {
			return noopHandle;
		}
	};

	const runFunction: ExecutionRuntime['runFunction'] = (input, args, callback) => {
		const store = currentStore();
		if (store && !store.recording.finished) store.recording.sawManual = true;
		return runPreparedFunctionFromStore(
			store,
			preparePlan(normalizeFunctionDefinition(input)),
			args,
			callback,
		);
	};

	const runFunctionPlans: ExecutionRuntime['runFunctionPlans'] = (
		plans,
		planIndex,
		args,
		callback,
		omitValues,
	) => {
		const store = currentStore();
		const plan = preparedPlansFor(plans)[planIndex];
		if (store && !store.recording.finished && !store.recording.sawAutomatic) {
			store.recording.sawAutomatic = true;
		}
		return plan
			? runPreparedFunctionFromStore(store, plan, args, callback, omitValues)
			: callback();
	};

	const prepareFunctionPlans: ExecutionRuntime['prepareFunctionPlans'] = (plans) =>
		preparedPlansFor(plans);

	function trace<TThis, TArgs extends unknown[], TResult>(
		input: string | { name: string; source?: RuntimeFunctionDefinition['source'] },
		fn: (this: TThis, ...args: TArgs) => TResult,
	): (this: TThis, ...args: TArgs) => TResult {
		const definition =
			typeof input === 'string'
				? manualFunctionDefinition(input)
				: { ...input, functionId: runtimeFunctionId(input) };
		const plan = preparePlan(definition);

		plan.metricsDeclaration ??= functionMetricsTraceDeclaration({
			runtimeId: definition.functionId,
		});

		return function __rasputinHandleRun__(this: TThis, ...args: TArgs): TResult {
			if (new.target) {
				throw new TypeError('execution.trace() wraps function calls, not constructors');
			}
			const receiver = this;
			const store = currentStore();
			if (store && !store.recording.finished) store.recording.sawManual = true;
			return runPreparedFunctionFromStore(store, plan, args, function __rasputinHandleRun__() {
				return fn.apply(receiver, args);
			});
		};
	}

	return {
		createScope,
		getErrorState,
		runFunction,
		runFunctionPlans,
		prepareFunctionPlans,
		runPreparedFunction,
		enterPreparedFunction,
		trace,
		close: () => {
			durationSampler?.stop();
		},
		getStats: () => ({
			...stats,
			...memoryBudget.getStats(),
			...journalPool.stats(),
			adaptiveNotifyFailures: 0,
			adaptiveRefreshFailures: 0,
			lastAdaptiveFailureKind: null,
			...hooks.getStats?.(),
			...(phases
				? {
						phaseAlsNs: Number(phases.alsNs),
						phaseMaterializeNs: Number(phases.materializeNs),
					}
				: {}),
		}),
	};
};
