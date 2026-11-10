import type {
	FunctionMetricsCallStart,
	FunctionMetricsCallTiming,
	FunctionMetricsCollector,
} from './function-metrics-collector';

export const finishMetricsCall = (
	collector: FunctionMetricsCollector,
	functionHandle: number,
	executionHandle: number,
	failed: boolean,
	timing?: FunctionMetricsCallTiming,
) => {
	try {
		collector.finishCall(functionHandle, executionHandle, failed, timing);
	} catch {
		// A metrics failure must not replace the application's result.
	}
};

const thenOf = (
	value: unknown,
): ((onFulfilled: () => void, onRejected: () => void) => void) | undefined => {
	try {
		if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
			return undefined;
		}
		if (!('then' in value)) return undefined;

		const then = value.then;
		if (typeof then !== 'function') return undefined;

		return (onFulfilled, onRejected) => {
			Reflect.apply(then, value, [onFulfilled, onRejected]);
		};
	} catch {
		// A throwing then getter must not replace the application's result.
		return undefined;
	}
};

const tryCallClock = (): bigint | undefined => {
	try {
		return process.hrtime.bigint();
	} catch {
		return undefined;
	}
};

export const startMetricsCall = (
	collector: FunctionMetricsCollector | undefined,
	functionHandle: number | undefined,
	executionHandle: number | undefined,
	options?: { startedNs?: bigint; measure?: boolean },
): FunctionMetricsCallStart | undefined => {
	if (!collector || functionHandle === undefined) return undefined;
	try {
		return collector.startCall(functionHandle, executionHandle, options);
	} catch {
		return undefined;
	}
};

export const completeMetricsResult = (
	collector: FunctionMetricsCollector,
	functionHandle: number,
	executionHandle: number,
	value: unknown,
	timing?: FunctionMetricsCallTiming,
	onSettled?: (endedNs: bigint | undefined) => void,
) => {
	const then = thenOf(value);
	if (!then) {
		finishMetricsCall(collector, functionHandle, executionHandle, false, timing);
		return;
	}

	let completed = false;
	const complete = (failed: boolean) => {
		if (completed) return;
		completed = true;
		const endedNs = timing !== undefined ? tryCallClock() : undefined;
		finishMetricsCall(
			collector,
			functionHandle,
			executionHandle,
			failed,
			timing === undefined ? undefined : { startedNs: timing.startedNs, endedNs },
		);
		try {
			onSettled?.(endedNs);
		} catch {
			// Recording the shared completion time must not replace the result.
		}
	};

	try {
		then(
			() => complete(false),
			() => complete(true),
		);
	} catch {
		complete(true);
	}
};
