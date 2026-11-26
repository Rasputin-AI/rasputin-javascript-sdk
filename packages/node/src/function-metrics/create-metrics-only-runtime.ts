import { AsyncLocalStorage } from 'node:async_hooks';
import {
	functionMetricsTraceDeclaration,
	type RuntimeFunctionDefinition,
	runtimeFunctionId,
} from '@rasputin-ai/core';
import {
	definitionFromEncodedPlan,
	type EncodedFunctionPlan,
	encodedPlanOmitsCallValues,
	passthroughHandle,
	runExactlyOnce,
} from '@rasputin-ai/recorder';
import type {
	ExecutionMetricsCollector,
	ExecutionMetricsState,
} from '../execution-metrics/execution-metrics-collector';
import { inertErrorObservation } from '../execution-recorder/error-observation';
import { executionOutcomeFailed, executionTypeKey } from '../execution-recorder/execution-identity';
import type {
	ExecutionFunctionDescriptor,
	ExecutionMetadata,
	ExecutionRecorderStats,
	ExecutionRuntime,
	PreparedCallHandle,
} from '../execution-recorder/execution-recorder-types';
import {
	estimatedCallBytesFor,
	type PreparedFunctionPlan,
} from '../execution-recorder/function-plan';
import { planCallDuration } from '../runtime-timing/call-duration';
import type { DurationSampler } from '../runtime-timing/dynamic-duration-sampling';
import { planExecutionDuration } from '../runtime-timing/execution-duration';
import { functionMetricDeclarationFor } from './function-metric-declaration-registry';
import type {
	FunctionMetricsCallStart,
	FunctionMetricsCollector,
} from './function-metrics-collector';
import { internPreparedMetrics } from './intern-prepared-metrics';
import {
	completeMetricsResult,
	finishMetricsCall,
	startMetricsCall,
} from './settle-function-metrics';

const emptyStats = (): ExecutionRecorderStats => ({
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
});

type MetricsStore = {
	execution: ExecutionMetadata;
	executionHandle: number | undefined;
	executionKey?: string;
	currentFunctionId?: string;
	startedAtNs: bigint;
	hasError: boolean;
	runFailed: boolean;
	executionMetrics?: ExecutionMetricsState;
};

const metricsStorage = new AsyncLocalStorage<MetricsStore>();

const tryCallClock = (): bigint | undefined => {
	try {
		return process.hrtime.bigint();
	} catch {
		return undefined;
	}
};

const mergeMetadata = (store: MetricsStore, metadata: Partial<ExecutionMetadata>) => {
	if (metadata.kind) store.execution.kind = metadata.kind;
	if (metadata.name !== undefined) store.execution.name = metadata.name;
	if (metadata.request) {
		store.execution.request = { ...store.execution.request, ...metadata.request };
	}
};

const definitionOf = (input: RuntimeFunctionDefinition | string): RuntimeFunctionDefinition => {
	if (typeof input === 'string')
		return { name: input, functionId: runtimeFunctionId({ name: input }) };
	return input;
};

const ensureExecutionHandle = (
	collector: FunctionMetricsCollector | undefined,
	store: MetricsStore | undefined,
) => {
	if (!collector || !store) return undefined;
	const key = executionTypeKey(store.execution);
	if (store.executionKey === key) return store.executionHandle;
	store.executionKey = key;
	store.executionHandle = collector.internExecutionKey(key);
	return store.executionHandle;
};

const settleStarted = (
	collector: FunctionMetricsCollector,
	functionHandle: number | undefined,
	executionHandle: number | undefined,
	started: FunctionMetricsCallStart | undefined,
	value: unknown,
	failed: boolean,
	endedNs?: bigint,
) => {
	if (!started || functionHandle === undefined || executionHandle === undefined) return;
	const timing = started.measure ? { startedNs: started.startedNs, endedNs } : undefined;
	if (failed) {
		finishMetricsCall(collector, functionHandle, executionHandle, true, timing);
		return;
	}
	completeMetricsResult(collector, functionHandle, executionHandle, value, timing);
};

const runWithMetrics = <T>(
	collector: FunctionMetricsCollector | undefined,
	durationSampler: DurationSampler | undefined,
	plan: PreparedFunctionPlan,
	store: MetricsStore | undefined,
	callback: () => T,
): T => {
	if (!collector) return callback();
	const duration = planCallDuration(durationSampler, {
		forceMeasure: false,
		executionType: store ? executionTypeKey(store.execution) : undefined,
		callerFunctionId: store?.currentFunctionId ?? '',
		functionId: plan.functionId,
	});
	const startedNs = duration.measure ? tryCallClock() : undefined;
	const functionHandle = internPreparedMetrics(collector, plan);
	const executionHandle =
		functionHandle !== undefined ? ensureExecutionHandle(collector, store) : undefined;
	const started = startMetricsCall(collector, functionHandle, executionHandle, {
		measure: duration.selected,
		...(duration.selected ? { startedNs } : {}),
	});
	const invoke = () => {
		try {
			const result = callback();
			settleStarted(
				collector,
				functionHandle,
				executionHandle,
				started,
				result,
				false,
				started?.measure && !(result instanceof Promise) ? tryCallClock() : undefined,
			);
			return result;
		} catch (error) {
			settleStarted(
				collector,
				functionHandle,
				executionHandle,
				started,
				error,
				true,
				started?.measure ? tryCallClock() : undefined,
			);
			throw error;
		}
	};
	if (!store || !durationSampler) return invoke();
	return metricsStorage.run({ ...store, currentFunctionId: plan.functionId }, invoke);
};

const metricsHandle = (
	collector: FunctionMetricsCollector | undefined,
	durationSampler: DurationSampler | undefined,
	plan: PreparedFunctionPlan,
	store: MetricsStore | undefined,
): PreparedCallHandle => {
	if (!collector) return passthroughHandle();
	const duration = planCallDuration(durationSampler, {
		forceMeasure: false,
		executionType: store ? executionTypeKey(store.execution) : undefined,
		callerFunctionId: store?.currentFunctionId ?? '',
		functionId: plan.functionId,
	});
	const startedNs = duration.measure ? tryCallClock() : undefined;
	const functionHandle = internPreparedMetrics(collector, plan);
	const executionHandle =
		functionHandle !== undefined ? ensureExecutionHandle(collector, store) : undefined;
	const started = startMetricsCall(collector, functionHandle, executionHandle, {
		measure: duration.selected,
		...(duration.selected ? { startedNs } : {}),
	});
	if (!started || functionHandle === undefined || executionHandle === undefined || !store) {
		return passthroughHandle();
	}
	let failed = false;
	let settled = false;
	let previousFunctionId = store.currentFunctionId;
	let callerClaimed = false;

	const claimCaller = () => {
		if (callerClaimed || !durationSampler) return;
		previousFunctionId = store.currentFunctionId;
		store.currentFunctionId = plan.functionId;
		callerClaimed = true;
	};

	const releaseCaller = () => {
		if (!callerClaimed) return;
		callerClaimed = false;
		if (previousFunctionId === undefined) delete store.currentFunctionId;
		else store.currentFunctionId = previousFunctionId;
	};

	claimCaller();

	return {
		leave: (value) => value,
		fail: () => {
			failed = true;
		},
		end: () => {
			if (settled) return;
			settled = true;
			releaseCaller();
			const endedNs = started.measure ? tryCallClock() : undefined;
			finishMetricsCall(
				collector,
				functionHandle,
				executionHandle,
				failed,
				started.measure ? { startedNs: started.startedNs, endedNs } : undefined,
			);
		},
		run: function __rasputinHandleRun__(callback) {
			return runExactlyOnce((invoke) => invoke(), callback);
		},
		suspend: (value) => {
			releaseCaller();
			return value;
		},
		resume: (value) => {
			claimCaller();
			return value;
		},
	};
};

export const createMetricsOnlyRuntime = (input: {
	functionMetrics?: FunctionMetricsCollector;
	executionMetrics?: ExecutionMetricsCollector;
	durationSampler?: DurationSampler;
}): ExecutionRuntime => {
	const collector = input.functionMetrics;
	const executionMetrics = input.executionMetrics;
	const durationSampler = input.durationSampler;
	const preparedModules = new WeakMap<readonly EncodedFunctionPlan[], PreparedFunctionPlan[]>();
	let nextRuntimePlanId = 1;

	const currentStore = () => metricsStorage.getStore();

	const planFor = (definition: RuntimeFunctionDefinition): PreparedFunctionPlan => ({
		runtimePlanId: nextRuntimePlanId++,
		definition,
		functionId: definition.functionId,
		excluded: false,
		estimatedCallBytes: estimatedCallBytesFor(definition.functionId),
		omitCallValues: false,
		metricsDeclaration:
			functionMetricDeclarationFor(definition.functionId) ??
			functionMetricsTraceDeclaration({
				runtimeId: definition.functionId,
			}),
	});

	const prepareEncoded = (plans: readonly EncodedFunctionPlan[]) => {
		const cached = preparedModules.get(plans);
		if (cached) return cached;
		const prepared = plans.map((encoded) => {
			const definition = definitionFromEncodedPlan(encoded);
			return {
				...planFor(definition),
				omitCallValues: encodedPlanOmitsCallValues(encoded),
				metricsDeclaration: functionMetricDeclarationFor(definition.functionId),
			};
		});
		preparedModules.set(plans, prepared);
		return prepared;
	};

	const runPrepared: ExecutionRuntime['runPreparedFunction'] = (plan, _args, callback) =>
		runWithMetrics(collector, durationSampler, plan, currentStore(), callback);

	function trace<TThis, TArgs extends unknown[], TResult>(
		input: string | ExecutionFunctionDescriptor,
		fn: (this: TThis, ...args: TArgs) => TResult,
	): (this: TThis, ...args: TArgs) => TResult {
		const definition =
			typeof input === 'string'
				? definitionOf(input)
				: { ...input, functionId: runtimeFunctionId(input) };
		const plan = planFor(definition);
		return function __rasputinHandleRun__(this: TThis, ...args: TArgs): TResult {
			if (new.target) {
				throw new TypeError('execution.trace() wraps function calls, not constructors');
			}
			return runPrepared(plan, args, () => fn.apply(this, args));
		};
	}

	const bindNamedExecutionMetrics = (store: MetricsStore) => {
		if (!executionMetrics || !store.executionMetrics) return;
		if (store.execution.kind === 'http') return;
		executionMetrics.bindIdentity(store.executionMetrics, executionTypeKey(store.execution));
	};

	const finishScope = (store: MetricsStore, next?: Partial<ExecutionMetadata>) => {
		if (next) {
			mergeMetadata(store, next);
		}
		if (!executionMetrics || !store.executionMetrics) return;
		if (store.executionMetrics.finished) return;
		const endedNs = tryCallClock();
		const executionKey = executionTypeKey(store.execution);
		executionMetrics.finishExecution(store.executionMetrics, {
			key: executionKey,
			failed: executionOutcomeFailed({
				hasError: store.hasError,
				runFailed: store.runFailed,
				status: store.execution.request?.status,
			}),
			measure: planExecutionDuration(durationSampler, executionKey).selected,
			startedNs: store.startedAtNs,
			...(endedNs === undefined ? {} : { endedNs }),
		});
	};

	return {
		createScope: (metadata) => {
			const store: MetricsStore = {
				execution: {
					...metadata,
					...(metadata.request ? { request: { ...metadata.request } } : {}),
				},
				executionHandle: undefined,
				startedAtNs: tryCallClock() ?? 0n,
				hasError: false,
				runFailed: false,
			};
			if (executionMetrics) {
				store.executionMetrics = executionMetrics.createState();
				bindNamedExecutionMetrics(store);
			}
			return {
				run: (callback) =>
					metricsStorage.run(store, () => {
						try {
							return callback();
						} catch (error) {
							store.runFailed = true;
							throw error;
						}
					}),
				getErrorState: () => undefined,
				observeError: () => {
					store.hasError = true;
					return inertErrorObservation();
				},
				finish: (next) => finishScope(store, next),
				mergeMetadata: (next) => {
					mergeMetadata(store, next);
					bindNamedExecutionMetrics(store);
				},
				captureInput: () => {},
			};
		},
		getErrorState: () => undefined,
		runFunction: (definition, args, callback) =>
			runPrepared(planFor(definitionOf(definition)), args, callback),
		runFunctionPlans: (plans, planIndex, args, callback) => {
			const plan = prepareEncoded(plans)[planIndex];
			return plan ? runPrepared(plan, args, callback) : callback();
		},
		prepareFunctionPlans: (plans) => prepareEncoded(plans),
		runPreparedFunction: runPrepared,
		enterPreparedFunction: (plan) =>
			metricsHandle(collector, durationSampler, plan, currentStore()),
		trace,
		getStats: () => emptyStats(),
		close: () => {
			durationSampler?.stop();
		},
	};
};
