/**
 * The execution recorder retains a bounded, concurrent-safe history only while a logical execution
 * is active, discards successful histories, and makes the matching snapshot available when an error
 * escapes. This is the core safety boundary for attaching useful runtime state to an exception
 * without allowing telemetry failures or unbounded storage to affect the host application.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { type RuntimeFunctionDefinition, runtimeFunctionId } from '@rasputin-ai/core';

import { CallAwareEventBuffer } from './call-aware-event-buffer';
import type {
	ExecutionEvent,
	ExecutionFunctionCallsSuppressedEvent,
	ExecutionFunctionEnterEvent,
	ExecutionMetadata,
	ExecutionRecorderOptions,
	ExecutionState,
	RasputinExecution,
} from './execution-recorder-types';
import { type RecorderMemoryAllocation, RecorderMemoryBudget } from './recorder-memory-budget';
import { safeSerialize, safeSerializeWithBytes } from './safe-serialize';
import { createSourceExclusionMatcher } from './source-exclusions';

type RepeatedCallGroup = {
	observedCalls: number;
	summary?: ExecutionFunctionCallsSuppressedEvent;
};

type ActiveExecution = {
	executionId: string;
	startedAt: string;
	startedAtNs: bigint;
	inlineRecorderTimeNs: bigint;
	execution: ExecutionMetadata;
	events: CallAwareEventBuffer;
	functions: Map<string, RuntimeFunctionDefinition>;
	repeatedCalls: Map<string, Map<number | undefined, RepeatedCallGroup>>;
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

const noOpExecution: RasputinExecution = {
	createScope: () => ({
		run: (callback) => callback(),
		getErrorState: () => undefined,
		finish: () => {},
	}),
	run: (_metadata, callback) => callback(),
	getErrorState: () => undefined,
	runFunction: (_functionId, _args, callback) => callback(),
	trace: (_functionId, fn) => fn,
	getStats: () => ({
		errorSnapshots: 0,
		successfulExecutionsDiscarded: 0,
		truncatedEvents: 0,
		repeatedCallsSuppressed: 0,
		activeExecutions: 0,
		peakActiveExecutions: 0,
		activeEstimatedBytes: 0,
		peakActiveEstimatedBytes: 0,
		memoryPressureExecutions: 0,
		memoryPressureDegradations: 0,
		valuesDroppedByMemoryBudget: 0,
		eventsDroppedByMemoryBudget: 0,
		partialErrorSnapshots: 0,
		measuredExecutions: 0,
		totalInlineWallTimeMs: 0,
		maxInlineWallTimeMs: 0,
	}),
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
	const excludesSource = createSourceExclusionMatcher(options.excludeSources);
	let executionCounter = 0;
	const errorExecutions = new WeakMap<object, ActiveExecution>();
	const stats = {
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

	const captureValue = (recording: ActiveExecution, value: unknown): unknown =>
		memoryBudget.captureValue(recording.memory, () => safeSerializeWithBytes(value, options));

	const stateFrom = (
		recording: ActiveExecution,
		endedAtNs = process.hrtime.bigint(),
	): ExecutionState => {
		const recorderStartedAtNs = process.hrtime.bigint();
		const events = recording.events
			.values()
			.map((event) => (event.type === 'function_calls_suppressed' ? { ...event } : event));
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

	const appendStandaloneEvent = (recording: ActiveExecution, event: ExecutionEvent) => {
		if (!memoryBudget.reserveStandaloneEvent(recording.memory)) return;
		const droppedBefore = recording.events.dropped;
		recording.events.append(event);
		countDroppedEvents(recording, droppedBefore);
	};

	const repeatedCallGroup = (
		recording: ActiveExecution,
		functionId: string,
		parentCallId: number | undefined,
	): RepeatedCallGroup => {
		let byParent = recording.repeatedCalls.get(functionId);
		if (!byParent) {
			byParent = new Map();
			recording.repeatedCalls.set(functionId, byParent);
		}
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
			value: safeSerialize(error, options),
			commit: () => {
				if (key) recording.capturedErrors.set(key, callId);
			},
		};
	};

	const captureCompletedThrow = (
		recording: ActiveExecution,
		functionId: string,
		args: ArrayLike<unknown>,
		parentCallId: number | undefined,
		startedAtNs: bigint,
		startedAtMs: number,
		error: unknown,
	) => {
		if (!memoryBudget.reserveCall(recording.memory, functionId)) {
			rememberError(error, recording);
			return;
		}

		const callId = ++recording.nextCallId;
		const capturedError = serializedError(recording, error, callId);
		const enter: ExecutionFunctionEnterEvent = {
			type: 'function_enter',
			callId,
			functionId,
			timestampMs: startedAtMs,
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
		if (retained) capturedError.commit();
		countDroppedEvents(recording, droppedBefore);
		rememberError(error, recording);
	};

	const recordSuppressedCall = (
		recording: ActiveExecution,
		group: RepeatedCallGroup,
		functionId: string,
		parentCallId: number | undefined,
		startedAtMs: number,
		durationMs: number,
	) => {
		stats.repeatedCallsSuppressed++;
		const endedAtMs = startedAtMs + durationMs;
		if (!group.summary) {
			group.summary = {
				type: 'function_calls_suppressed',
				functionId,
				timestampMs: startedAtMs,
				lastTimestampMs: endedAtMs,
				suppressedCallCount: 1,
				totalDurationMs: durationMs,
				...(parentCallId === undefined ? {} : { parentCallId }),
			};
			appendStandaloneEvent(recording, group.summary);
			return;
		}

		group.summary.lastTimestampMs = endedAtMs;
		group.summary.suppressedCallCount++;
		group.summary.totalDurationMs =
			Math.round((group.summary.totalDurationMs + durationMs) * 10_000) / 10_000;
		if (!recording.events.contains(group.summary)) appendStandaloneEvent(recording, group.summary);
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
				repeatedCalls: new Map(),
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

	const runFunction: RasputinExecution['runFunction'] = (input, args, callback) => {
		const store = storage.getStore();
		if (!store || store.recording.finished) return callback();
		const definition = normalizeFunctionDefinition(input);
		const functionId = definition.functionId;
		const recorderStartedAtNs = process.hrtime.bigint();
		if (store.suppressCapture || excludesSource(definition)) {
			return storage.run({ ...store, suppressCapture: true }, () => {
				addRecorderTime(store.recording, process.hrtime.bigint() - recorderStartedAtNs);
				return callback();
			});
		}
		store.recording.functions.set(functionId, definition);
		const parentCallId = store.currentCallId;
		const group = repeatedCallGroup(store.recording, functionId, parentCallId);
		group.observedCalls++;
		if (group.observedCalls > maxCapturedCallsPerFunction) {
			const startedAtNs = process.hrtime.bigint();
			const startedAtMs = elapsedMs(store.recording.startedAtNs, startedAtNs);
			const captureSuccess = () =>
				recordSuppressedCall(
					store.recording,
					group,
					functionId,
					parentCallId,
					startedAtMs,
					elapsedMs(startedAtNs),
				);

			// This is already inside the execution's async context. Avoiding another context hop
			// keeps the deliberately cheap repeated-call path from becoming the hot path itself.
			return observeRecordedCallback(
				store.recording,
				recorderStartedAtNs,
				callback,
				captureSuccess,
				(error) =>
					captureCompletedThrow(
						store.recording,
						functionId,
						args,
						parentCallId,
						startedAtNs,
						startedAtMs,
						error,
					),
			);
		}

		const startedAtNs = process.hrtime.bigint();
		if (!store.recording.events.canStartCall()) {
			const startedAtMs = elapsedMs(store.recording.startedAtNs, startedAtNs);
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
						captureCompletedThrow(
							store.recording,
							functionId,
							args,
							parentCallId,
							startedAtNs,
							startedAtMs,
							error,
						),
				),
			);
		}

		if (!memoryBudget.reserveCall(store.recording.memory, functionId)) {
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
			functionId,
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
					capturedError.commit();
					rememberError(error, store.recording);
				},
			),
		);
	};

	function trace<TThis, TArgs extends unknown[], TResult>(
		input: string | { name: string; source?: RuntimeFunctionDefinition['source'] },
		fn: (this: TThis, ...args: TArgs) => TResult,
	): (this: TThis, ...args: TArgs) => TResult {
		const definition =
			typeof input === 'string'
				? manualFunctionDefinition(input)
				: { ...input, functionId: runtimeFunctionId(input) };
		return function traced(this: TThis, ...args: TArgs): TResult {
			return runFunction(definition, args, () => fn.apply(this, args));
		};
	}

	return {
		createScope,
		run,
		getErrorState,
		runFunction,
		trace,
		getStats: () => ({ ...stats, ...memoryBudget.getStats() }),
	};
};
