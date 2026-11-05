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
import { inertErrorObservation } from '../execution-recorder/error-observation';
import { executionTypeKey } from '../execution-recorder/execution-identity';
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
import { functionMetricDeclarationFor } from './function-metric-declaration-registry';
import type { FunctionMetricsCollector } from './function-metrics-collector';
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

const bindExecutionHandle = (collector: FunctionMetricsCollector, store: MetricsStore) => {
	store.executionHandle = collector.internExecutionKey(executionTypeKey(store.execution));
};

const runWithMetrics = <T>(
	collector: FunctionMetricsCollector,
	plan: PreparedFunctionPlan,
	executionHandle: number | undefined,
	callback: () => T,
): T => {
	const functionHandle = internPreparedMetrics(collector, plan);
	const startedNs = startMetricsCall(collector, functionHandle, executionHandle);
	try {
		const result = callback();
		if (startedNs !== undefined && functionHandle !== undefined && executionHandle !== undefined) {
			completeMetricsResult(collector, functionHandle, executionHandle, startedNs, result);
		}
		return result;
	} catch (error) {
		if (startedNs !== undefined && functionHandle !== undefined && executionHandle !== undefined) {
			finishMetricsCall(collector, functionHandle, executionHandle, startedNs, true);
		}
		throw error;
	}
};

const metricsHandle = (
	collector: FunctionMetricsCollector,
	plan: PreparedFunctionPlan,
	executionHandle: number | undefined,
): PreparedCallHandle => {
	const functionHandle = internPreparedMetrics(collector, plan);
	const startedNs = startMetricsCall(collector, functionHandle, executionHandle);
	if (startedNs === undefined || functionHandle === undefined || executionHandle === undefined) {
		return passthroughHandle();
	}

	let failed = false;
	let settled = false;
	return {
		leave: (value) => value,
		fail: () => {
			failed = true;
		},
		end: () => {
			if (settled) return;
			settled = true;
			finishMetricsCall(collector, functionHandle, executionHandle, startedNs, failed);
		},
		run: function __rasputinHandleRun__(callback) {
			return runExactlyOnce((invoke) => invoke(), callback);
		},
		suspend: (value) => value,
		resume: (value) => value,
	};
};

export const createMetricsOnlyRuntime = (collector: FunctionMetricsCollector): ExecutionRuntime => {
	const storage = new AsyncLocalStorage<MetricsStore>();
	const preparedModules = new WeakMap<readonly EncodedFunctionPlan[], PreparedFunctionPlan[]>();
	let nextRuntimePlanId = 1;

	const currentHandle = () => storage.getStore()?.executionHandle;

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
		runWithMetrics(collector, plan, currentHandle(), callback);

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

	return {
		createScope: (metadata) => {
			const store: MetricsStore = {
				execution: {
					...metadata,
					...(metadata.request ? { request: { ...metadata.request } } : {}),
				},
				executionHandle: undefined,
			};
			bindExecutionHandle(collector, store);
			return {
				run: (callback) => storage.run(store, callback),
				getErrorState: () => undefined,
				observeError: () => inertErrorObservation(),
				finish: (next) => {
					if (next) {
						mergeMetadata(store, next);
						bindExecutionHandle(collector, store);
					}
				},
				mergeMetadata: (next) => {
					mergeMetadata(store, next);
					bindExecutionHandle(collector, store);
				},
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
		enterPreparedFunction: (plan) => metricsHandle(collector, plan, currentHandle()),
		trace,
		getStats: () => emptyStats(),
		close: () => {},
	};
};
