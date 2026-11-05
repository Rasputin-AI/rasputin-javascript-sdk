import type { FunctionMetricsCollector } from './function-metrics-collector';

export const finishMetricsCall = (
	collector: FunctionMetricsCollector,
	functionHandle: number,
	executionHandle: number,
	startedNs: bigint,
	failed: boolean,
	endedNs?: bigint,
) => {
	try {
		collector.finishCall(functionHandle, executionHandle, startedNs, failed, endedNs);
	} catch {
		// A metrics failure must not replace the application's result.
	}
};

const thenOf = (
	value: unknown,
): ((onFulfilled: () => void, onRejected: () => void) => void) | undefined => {
	if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
		return undefined;
	}
	if (!('then' in value)) return undefined;

	const then = value.then;
	if (typeof then !== 'function') return undefined;

	return (onFulfilled, onRejected) => {
		Reflect.apply(then, value, [onFulfilled, onRejected]);
	};
};

export const startMetricsCall = (
	collector: FunctionMetricsCollector | undefined,
	functionHandle: number | undefined,
	executionHandle: number | undefined,
	startedNs?: bigint,
): bigint | undefined => {
	if (!collector || functionHandle === undefined) return undefined;
	try {
		return collector.startCall(functionHandle, executionHandle, startedNs);
	} catch {
		return undefined;
	}
};

export const completeMetricsResult = (
	collector: FunctionMetricsCollector,
	functionHandle: number,
	executionHandle: number,
	startedNs: bigint,
	value: unknown,
) => {
	const then = thenOf(value);
	if (!then) {
		finishMetricsCall(collector, functionHandle, executionHandle, startedNs, false);
		return;
	}

	try {
		then(
			() => finishMetricsCall(collector, functionHandle, executionHandle, startedNs, false),
			() => finishMetricsCall(collector, functionHandle, executionHandle, startedNs, true),
		);
	} catch {
		finishMetricsCall(collector, functionHandle, executionHandle, startedNs, true);
	}
};
