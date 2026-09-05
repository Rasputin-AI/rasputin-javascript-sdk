/**
 * The execution recorder retains a bounded, concurrent-safe history only while a logical execution
 * is active, discards successful histories, and makes the matching snapshot available when an error
 * escapes. This is the core safety boundary for attaching useful runtime state to an exception
 * without allowing telemetry failures or unbounded storage to affect the host application.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { type RuntimeFunctionDefinition, runtimeFunctionId } from '@rasputin-ai/core';

import {
	CallAwareEventBuffer,
	type CompactSuppression,
	isSuppressionPlaceholder,
} from './call-aware-event-buffer';
import type {
	ExecutionEvent,
	ExecutionFunctionCallsSuppressedEvent,
	ExecutionFunctionEnterEvent,
	ExecutionMetadata,
	ExecutionRecorderOptions,
	ExecutionState,
	RasputinExecution,
} from './execution-recorder-types';
import {
	definitionFromEncodedPlan,
	type EncodedFunctionPlan,
	estimatedCallBytesFor,
	type PreparedFunctionPlan,
} from './function-plan';
import { type RecorderMemoryAllocation, RecorderMemoryBudget } from './recorder-memory-budget';
import { createSafeSerializer } from './safe-serialize';
import { createSourceExclusionMatcher } from './source-exclusions';

type RepeatedCallGroup = {
	observedCalls: number;
	suppressed?: CompactSuppression;
};

type RepeatedCallPlanSlot = {
	root?: RepeatedCallGroup;
	byParent?: Map<number, RepeatedCallGroup>;
};

type ActiveExecution = {
	executionId: string;
	startedAt: string;
	startedAtNs: bigint;
	inlineRecorderTimeNs: bigint;
	execution: ExecutionMetadata;
	events: CallAwareEventBuffer;
	functions: Map<string, RuntimeFunctionDefinition>;
	repeatedCalls: Array<RepeatedCallPlanSlot | undefined>;
	capturedErrors: WeakMap<object, number>;
	nextCallId: number;
	finished: boolean;
	hasError: boolean;
	finishedAtNs?: bigint;
	memory: RecorderMemoryAllocation;
	partialSnapshotCounted: boolean;
};

type ExecutionStore = {
	recording: ActiveExecution;
	currentCallId?: number;
	suppressCapture?: boolean;
};

const DEFAULT_MAX_ACTIVE_MEMORY_BYTES = 64 * 1024 * 1024;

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
	if (nanoseconds > 0n) recording.inlineRecorderTimeNs += nanoseconds;
};

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
	Boolean(value) && typeof (value as PromiseLike<unknown>).then === 'function';

const notifyObserver = (observer: (value: unknown) => void, value: unknown) => {
	try {
		observer(value);
	} catch {
		// Recorder failures must not replace an application's result or thrown error.
	}
};

const observeCallback = <T>(
	callback: () => T,
	onReturn: (value: unknown) => void,
	onThrow: (error: unknown) => void,
): T => {
	let result: T;
	try {
		result = callback();
	} catch (error) {
		notifyObserver(onThrow, error);
		throw error;
	}

	if (isPromiseLike(result)) {
		return result.then(
			(value) => {
				notifyObserver(onReturn, value);
				return value;
			},
			(error) => {
				notifyObserver(onThrow, error);
				throw error;
			},
		) as T;
	}

	notifyObserver(onReturn, result);
	return result;
};

const observeRecordedCallback = <T>(
	recording: ActiveExecution,
	recorderStartedAtNs: bigint,
	callback: () => T,
	onReturn: (value: unknown) => void,
	onThrow: (error: unknown) => void,
): T => {
	const callbackStartedAtNs = process.hrtime.bigint();
	const recordExitWork = (callbackEndedAtNs: bigint) => {
		addRecorderTime(recording, callbackStartedAtNs - recorderStartedAtNs);
		addRecorderTime(recording, process.hrtime.bigint() - callbackEndedAtNs);
	};

	let result: T;
	try {
		result = callback();
	} catch (error) {
		const callbackEndedAtNs = process.hrtime.bigint();
		notifyObserver(onThrow, error);
		recordExitWork(callbackEndedAtNs);
		throw error;
	}

	if (isPromiseLike(result)) {
		return result.then(
			(value) => {
				const callbackEndedAtNs = process.hrtime.bigint();
				notifyObserver(onReturn, value);
				recordExitWork(callbackEndedAtNs);
				return value;
			},
			(error) => {
				const callbackEndedAtNs = process.hrtime.bigint();
				notifyObserver(onThrow, error);
				recordExitWork(callbackEndedAtNs);
				throw error;
			},
		) as T;
	}

	const callbackEndedAtNs = process.hrtime.bigint();
	notifyObserver(onReturn, result);
	recordExitWork(callbackEndedAtNs);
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
};

const noOpExecution: RasputinExecution = {
	createScope: () => ({
		run: (callback) => callback(),
		getErrorState: () => undefined,
		finish: () => {},
	}),
	run: (_metadata, callback) => callback(),
	getErrorState: () => undefined,
	runFunction: (_functionId, _args, callback) => callback(),
	runFunctionPlans: (_plans, _planIndex, _args, callback) => callback(),
	prepareFunctionPlans: () => [],
	runPreparedFunction: (_plan, _args, callback) => callback(),
	trace: (_functionId, fn) => fn,
	getStats: () => ({ ...emptyStats }),
};

const mergeExecutionMetadata = (
	target: ExecutionMetadata,
	metadata: Partial<ExecutionMetadata>,
) => {
	if (metadata.kind) target.kind = metadata.kind;
	if (metadata.name !== undefined) target.name = metadata.name;
	if (metadata.request) target.request = { ...target.request, ...metadata.request };
};

/** Bounded, error-only execution recorder for application functions. */
export const createExecutionRecorder = (
	options: ExecutionRecorderOptions | undefined,
): RasputinExecution => {
	if (!options?.enabled) return noOpExecution;

	const storage = new AsyncLocalStorage<ExecutionStore>();
	const maxEventsPerExecution = Math.max(2, Math.floor(options.maxEventsPerExecution ?? 500));
	const maxCapturedCallsPerFunction = Math.max(
		1,
		Math.floor(options.maxCapturedCallsPerFunction ?? 3),
	);
	const maxActiveMemoryBytes = Math.max(
		0,
		Math.floor(options.maxActiveMemoryBytes ?? DEFAULT_MAX_ACTIVE_MEMORY_BYTES),
	);
	const memoryBudget = new RecorderMemoryBudget(
		maxActiveMemoryBytes,
		options.maxSerializedValueBytes ?? 8 * 1024,
	);
	const serializer = createSafeSerializer(options);
	const excludesSource = createSourceExclusionMatcher(options.excludeSources);
	let executionCounter = 0;
	let nextRuntimePlanId = 1;
	const internedPlans = new Map<string, PreparedFunctionPlan>();
	const preparedModules = new WeakMap<readonly EncodedFunctionPlan[], PreparedFunctionPlan[]>();
	const errorExecutions = new WeakMap<object, ActiveExecution>();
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
	};

	const recordInlineTiming = (recording: ActiveExecution) => {
		const inlineWallTimeMs = roundedMilliseconds(recording.inlineRecorderTimeNs);
		stats.measuredExecutions++;
		stats.totalInlineWallTimeMs =
			Math.round((stats.totalInlineWallTimeMs + inlineWallTimeMs) * 10_000) / 10_000;
		stats.maxInlineWallTimeMs = Math.max(stats.maxInlineWallTimeMs, inlineWallTimeMs);
	};

	const serializeAndCount = (value: unknown) => {
		const serialized = serializer.serializeWithBytes(value);
		stats.serializedValues++;
		stats.serializedValueNodes += serialized.visitedNodes;
		stats.serializedValueBytes += serialized.bytes;
		return serialized;
	};

	const captureValue = (recording: ActiveExecution, value: unknown): unknown =>
		memoryBudget.captureValue(recording.memory, () => serializeAndCount(value));

	const preparePlan = (definition: RuntimeFunctionDefinition): PreparedFunctionPlan => {
		const existing = internedPlans.get(definition.functionId);
		if (existing) return existing;
		const plan: PreparedFunctionPlan = {
			runtimePlanId: nextRuntimePlanId++,
			definition,
			functionId: definition.functionId,
			excluded: excludesSource(definition),
			estimatedCallBytes: estimatedCallBytesFor(definition.functionId),
		};
		internedPlans.set(definition.functionId, plan);
		return plan;
	};

	const preparedPlansFor = (plans: readonly EncodedFunctionPlan[]): PreparedFunctionPlan[] => {
		const cached = preparedModules.get(plans);
		if (cached) return cached;
		const prepared = plans.map((encoded) => {
			const definition = definitionFromEncodedPlan(encoded);
			return {
				runtimePlanId: nextRuntimePlanId++,
				definition,
				functionId: definition.functionId,
				excluded: excludesSource(definition),
				estimatedCallBytes: estimatedCallBytesFor(definition.functionId),
			};
		});
		preparedModules.set(plans, prepared);
		return prepared;
	};

	const snapshotSuppressed = (
		group: CompactSuppression,
		startedAtNs: bigint,
	): ExecutionFunctionCallsSuppressedEvent => ({
		type: 'function_calls_suppressed',
		functionId: group.functionId,
		timestampMs: elapsedMs(startedAtNs, group.firstTimestampNs),
		lastTimestampMs: elapsedMs(startedAtNs, group.lastTimestampNs),
		suppressedCallCount: group.count,
		totalDurationMs: roundedMilliseconds(group.totalDurationNs),
		...(group.parentCallId === undefined ? {} : { parentCallId: group.parentCallId }),
	});

	const stateFrom = (
		recording: ActiveExecution,
		endedAtNs = process.hrtime.bigint(),
	): ExecutionState => {
		const recorderStartedAtNs = process.hrtime.bigint();
		const events = recording.events
			.values()
			.map((item) =>
				isSuppressionPlaceholder(item)
					? snapshotSuppressed(item.group, recording.startedAtNs)
					: item,
			);
		const referencedFunctionIds = new Set(
			events.flatMap((event) =>
				event.type === 'function_enter' || event.type === 'function_calls_suppressed'
					? [event.functionId]
					: [],
			),
		);
		const state: ExecutionState = {
			version: 2,
			executionId: recording.executionId,
			startedAt: recording.startedAt,
			durationMs: elapsedMs(recording.startedAtNs, endedAtNs),
			recorder: { inlineWallTimeMs: 0 },
			execution: {
				...recording.execution,
				...(recording.execution.request ? { request: { ...recording.execution.request } } : {}),
			},
			functions: [...recording.functions.values()].filter((definition) =>
				referencedFunctionIds.has(definition.functionId),
			),
			events,
			...(recording.events.dropped > 0
				? { truncated: { eventsDropped: recording.events.dropped } }
				: {}),
			...(recording.memory.underPressure
				? {
						capture: {
							completeness: 'partial' as const,
							reason: 'process_memory_budget' as const,
							valuesDropped: recording.memory.valuesDropped,
							eventsDropped: recording.memory.eventsDropped,
						},
					}
				: {}),
		};
		addRecorderTime(recording, process.hrtime.bigint() - recorderStartedAtNs);
		state.recorder = { inlineWallTimeMs: roundedMilliseconds(recording.inlineRecorderTimeNs) };
		return state;
	};

	const rememberError = (error: unknown, recording: ActiveExecution) => {
		recording.hasError = true;
		if ((typeof error !== 'object' && typeof error !== 'function') || error === null) return;
		if (!errorExecutions.has(error)) {
			stats.errorSnapshots++;
			if (recording.memory.underPressure && !recording.partialSnapshotCounted) {
				recording.partialSnapshotCounted = true;
				stats.partialErrorSnapshots++;
			}
		}
		errorExecutions.set(error, recording);
	};

	const countDroppedEvents = (recording: ActiveExecution, droppedBefore: number) => {
		stats.truncatedEvents += recording.events.dropped - droppedBefore;
	};

	const appendSuppressedPlaceholder = (recording: ActiveExecution, group: CompactSuppression) => {
		if (!memoryBudget.reserveStandaloneEvent(recording.memory)) return;
		const droppedBefore = recording.events.dropped;
		recording.events.appendSuppressed(group);
		countDroppedEvents(recording, droppedBefore);
	};

	const repeatedCallGroup = (
		recording: ActiveExecution,
		runtimePlanId: number,
		parentCallId: number | undefined,
	): RepeatedCallGroup => {
		const slots = recording.repeatedCalls;
		let slot = slots[runtimePlanId];
		if (!slot) {
			slot = {};
			slots[runtimePlanId] = slot;
		}
		if (parentCallId === undefined) {
			if (!slot.root) slot.root = { observedCalls: 0 };
			return slot.root;
		}
		if (!slot.byParent) slot.byParent = new Map();
		const byParent = slot.byParent;
		let group = byParent.get(parentCallId);
		if (!group) {
			group = { observedCalls: 0 };
			byParent.set(parentCallId, group);
		}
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
			value: serializeAndCount(error).value,
			commit: () => {
				if (key) recording.capturedErrors.set(key, callId);
			},
		};
	};

	const captureCompletedThrow = (
		recording: ActiveExecution,
		plan: PreparedFunctionPlan,
		args: ArrayLike<unknown>,
		parentCallId: number | undefined,
		startedAtNs: bigint,
		error: unknown,
	) => {
		if (!memoryBudget.reserveCall(recording.memory, plan.estimatedCallBytes)) {
			rememberError(error, recording);
			return;
		}

		const callId = ++recording.nextCallId;
		const capturedError = serializedError(recording, error, callId);
		const enter: ExecutionFunctionEnterEvent = {
			type: 'function_enter',
			callId,
			functionId: plan.functionId,
			timestampMs: elapsedMs(recording.startedAtNs, startedAtNs),
			args: Array.from(args, (argument) => captureValue(recording, argument)),
			...(parentCallId === undefined ? {} : { parentCallId }),
		};
		const terminal: ExecutionEvent = {
			type: 'function_throw',
			callId,
			timestampMs: elapsedMs(recording.startedAtNs),
			durationMs: elapsedMs(startedAtNs),
			error: capturedError.value,
		};
		const droppedBefore = recording.events.dropped;
		const retained = recording.events.forceCompletedCall(enter, terminal);
		if (retained) {
			stats.functionCallsCaptured++;
			capturedError.commit();
		}
		countDroppedEvents(recording, droppedBefore);
		rememberError(error, recording);
	};

	const recordSuppressedCall = (
		recording: ActiveExecution,
		group: RepeatedCallGroup,
		functionId: string,
		parentCallId: number | undefined,
		startedAtNs: bigint,
		endedAtNs: bigint,
	) => {
		stats.repeatedCallsSuppressed++;
		const durationNs = endedAtNs - startedAtNs;
		if (!group.suppressed) {
			group.suppressed = {
				count: 1,
				firstTimestampNs: startedAtNs,
				lastTimestampNs: endedAtNs,
				totalDurationNs: durationNs,
				functionId,
				...(parentCallId === undefined ? {} : { parentCallId }),
			};
			appendSuppressedPlaceholder(recording, group.suppressed);
			return;
		}

		const suppressed = group.suppressed;
		suppressed.count++;
		suppressed.lastTimestampNs = endedAtNs;
		suppressed.totalDurationNs += durationNs;
		if (!suppressed.retainedSlot) {
			appendSuppressedPlaceholder(recording, suppressed);
		}
	};

	const finish = (store: ExecutionStore, metadata?: Partial<ExecutionMetadata>) => {
		const { recording } = store;
		if (recording.finished) return;
		const recorderStartedAtNs = process.hrtime.bigint();
		recording.finished = true;
		if (metadata) mergeExecutionMetadata(recording.execution, metadata);
		memoryBudget.release(recording.memory);
		stats.activeExecutions = Math.max(0, stats.activeExecutions - 1);
		if (!recording.hasError) stats.successfulExecutionsDiscarded++;
		recording.finishedAtNs = process.hrtime.bigint();
		addRecorderTime(recording, recording.finishedAtNs - recorderStartedAtNs);
		recordInlineTiming(recording);
	};

	const createScope: RasputinExecution['createScope'] = (metadata) => {
		const recorderStartedAtNs = process.hrtime.bigint();
		try {
			const recording: ActiveExecution = {
				executionId: `${Date.now()}-${process.pid}-${++executionCounter}`,
				startedAt: new Date().toISOString(),
				startedAtNs: recorderStartedAtNs,
				inlineRecorderTimeNs: 0n,
				execution: {
					...metadata,
					...(metadata.request ? { request: { ...metadata.request } } : {}),
				},
				events: new CallAwareEventBuffer(maxEventsPerExecution),
				functions: new Map(),
				repeatedCalls: [],
				capturedErrors: new WeakMap(),
				nextCallId: 0,
				finished: false,
				hasError: false,
				memory: memoryBudget.startExecution(),
				partialSnapshotCounted: false,
			};
			stats.activeExecutions++;
			stats.peakActiveExecutions = Math.max(stats.peakActiveExecutions, stats.activeExecutions);
			addRecorderTime(recording, process.hrtime.bigint() - recorderStartedAtNs);
			const store: ExecutionStore = { recording };
			return {
				run: (callback) => {
					const runStartedAtNs = process.hrtime.bigint();
					return storage.run(store, () => {
						addRecorderTime(recording, process.hrtime.bigint() - runStartedAtNs);
						return callback();
					});
				},
				getErrorState: (error, errorMetadata) => {
					const getStateStartedAtNs = process.hrtime.bigint();
					if (errorMetadata) mergeExecutionMetadata(recording.execution, errorMetadata);
					rememberError(error, recording);
					addRecorderTime(recording, process.hrtime.bigint() - getStateStartedAtNs);
					return stateFrom(recording, recording.finishedAtNs);
				},
				finish: (finishMetadata) => finish(store, finishMetadata),
			};
		} catch {
			return noOpExecution.createScope(metadata);
		}
	};

	const run: RasputinExecution['run'] = (metadata, callback) => {
		const scope = createScope(metadata);
		return scope.run(() =>
			observeCallback(
				callback,
				() => scope.finish(),
				(error) => {
					try {
						const store = storage.getStore();
						if (store) {
							const recorderStartedAtNs = process.hrtime.bigint();
							rememberError(error, store.recording);
							addRecorderTime(store.recording, process.hrtime.bigint() - recorderStartedAtNs);
						}
					} finally {
						scope.finish();
					}
				},
			),
		);
	};

	const getErrorState: RasputinExecution['getErrorState'] = (error, metadata) => {
		const getStateStartedAtNs = process.hrtime.bigint();
		try {
			const weakKey =
				(typeof error === 'object' || typeof error === 'function') && error !== null
					? error
					: undefined;
			const recording =
				(weakKey ? errorExecutions.get(weakKey) : undefined) ?? storage.getStore()?.recording;
			if (!recording) return undefined;
			if (metadata) mergeExecutionMetadata(recording.execution, metadata);
			rememberError(error, recording);
			addRecorderTime(recording, process.hrtime.bigint() - getStateStartedAtNs);
			return stateFrom(recording, recording.finishedAtNs);
		} catch {
			return undefined;
		}
	};

	const runPreparedFunction: RasputinExecution['runPreparedFunction'] = (plan, args, callback) => {
		const store = storage.getStore();
		if (!store || store.recording.finished) return callback();
		stats.functionCallsObserved++;
		const recorderStartedAtNs = process.hrtime.bigint();
		if (store.suppressCapture || plan.excluded) {
			stats.functionCallsExcluded++;
			return storage.run({ ...store, suppressCapture: true }, () => {
				addRecorderTime(store.recording, process.hrtime.bigint() - recorderStartedAtNs);
				return callback();
			});
		}

		const parentCallId = store.currentCallId;
		const group = repeatedCallGroup(store.recording, plan.runtimePlanId, parentCallId);
		group.observedCalls++;
		if (group.observedCalls === 1) {
			store.recording.functions.set(plan.functionId, plan.definition);
		}

		if (group.observedCalls > maxCapturedCallsPerFunction) {
			const startedAtNs = process.hrtime.bigint();
			try {
				const result = callback();
				if (isPromiseLike(result)) {
					addRecorderTime(store.recording, startedAtNs - recorderStartedAtNs);
					return result.then(
						(value) => {
							const callbackEndedAtNs = process.hrtime.bigint();
							recordSuppressedCall(
								store.recording,
								group,
								plan.functionId,
								parentCallId,
								startedAtNs,
								callbackEndedAtNs,
							);
							addRecorderTime(store.recording, process.hrtime.bigint() - callbackEndedAtNs);
							return value;
						},
						(error: unknown) => {
							const callbackEndedAtNs = process.hrtime.bigint();
							captureCompletedThrow(store.recording, plan, args, parentCallId, startedAtNs, error);
							addRecorderTime(store.recording, process.hrtime.bigint() - callbackEndedAtNs);
							throw error;
						},
					) as ReturnType<typeof callback>;
				}

				const callbackEndedAtNs = process.hrtime.bigint();
				recordSuppressedCall(
					store.recording,
					group,
					plan.functionId,
					parentCallId,
					startedAtNs,
					callbackEndedAtNs,
				);
				addRecorderTime(store.recording, startedAtNs - recorderStartedAtNs);
				addRecorderTime(store.recording, process.hrtime.bigint() - callbackEndedAtNs);
				return result;
			} catch (error) {
				const callbackEndedAtNs = process.hrtime.bigint();
				captureCompletedThrow(store.recording, plan, args, parentCallId, startedAtNs, error);
				addRecorderTime(store.recording, startedAtNs - recorderStartedAtNs);
				addRecorderTime(store.recording, process.hrtime.bigint() - callbackEndedAtNs);
				throw error;
			}
		}

		const startedAtNs = process.hrtime.bigint();
		if (!store.recording.events.canStartCall()) {
			const captureSuccess = () => {
				const droppedBefore = store.recording.events.dropped;
				store.recording.events.dropCall();
				countDroppedEvents(store.recording, droppedBefore);
			};
			return storage.run(store, () =>
				observeRecordedCallback(
					store.recording,
					recorderStartedAtNs,
					callback,
					captureSuccess,
					(error) =>
						captureCompletedThrow(store.recording, plan, args, parentCallId, startedAtNs, error),
				),
			);
		}

		if (!memoryBudget.reserveCall(store.recording.memory, plan.estimatedCallBytes)) {
			return observeRecordedCallback(
				store.recording,
				recorderStartedAtNs,
				callback,
				() => {},
				(error) => rememberError(error, store.recording),
			);
		}

		const callId = ++store.recording.nextCallId;
		const enter: ExecutionFunctionEnterEvent = {
			type: 'function_enter',
			callId,
			functionId: plan.functionId,
			timestampMs: elapsedMs(store.recording.startedAtNs),
			args: Array.from(args, (argument) => captureValue(store.recording, argument)),
			...(parentCallId === undefined ? {} : { parentCallId }),
		};
		store.recording.events.startCall(enter);
		const callStore: ExecutionStore = { recording: store.recording, currentCallId: callId };

		return storage.run(callStore, () =>
			observeRecordedCallback(
				store.recording,
				recorderStartedAtNs,
				callback,
				(value) => {
					store.recording.events.finishCall({
						type: 'function_exit',
						callId,
						timestampMs: elapsedMs(store.recording.startedAtNs),
						durationMs: elapsedMs(startedAtNs),
						returnValue: captureValue(store.recording, value),
					});
					stats.functionCallsCaptured++;
				},
				(error) => {
					const capturedError = serializedError(store.recording, error, callId);
					store.recording.events.finishCall({
						type: 'function_throw',
						callId,
						timestampMs: elapsedMs(store.recording.startedAtNs),
						durationMs: elapsedMs(startedAtNs),
						error: capturedError.value,
					});
					stats.functionCallsCaptured++;
					capturedError.commit();
					rememberError(error, store.recording);
				},
			),
		);
	};

	const runFunction: RasputinExecution['runFunction'] = (input, args, callback) =>
		runPreparedFunction(preparePlan(normalizeFunctionDefinition(input)), args, callback);

	const runFunctionPlans: RasputinExecution['runFunctionPlans'] = (
		plans,
		planIndex,
		args,
		callback,
	) => {
		const plan = preparedPlansFor(plans)[planIndex];
		return plan ? runPreparedFunction(plan, args, callback) : callback();
	};

	const prepareFunctionPlans: RasputinExecution['prepareFunctionPlans'] = (plans) =>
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
		return function traced(this: TThis, ...args: TArgs): TResult {
			return runPreparedFunction(plan, args, () => fn.apply(this, args));
		};
	}

	return {
		createScope,
		run,
		getErrorState,
		runFunction,
		runFunctionPlans,
		prepareFunctionPlans,
		runPreparedFunction,
		trace,
		getStats: () => ({ ...stats, ...memoryBudget.getStats() }),
	};
};
