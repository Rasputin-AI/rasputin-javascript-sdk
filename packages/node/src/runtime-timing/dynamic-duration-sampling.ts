/** Exclusive 0-based index upper bound for each duration-sampling stage. */
const DYNAMIC_DURATION_SAMPLE_STAGES = [
	{ below: 10, divisor: 1 },
	{ below: 30, divisor: 2 },
	{ below: 100, divisor: 3 },
	{ below: 500, divisor: 11 },
	{ below: 1000, divisor: 23 },
	{ below: 5000, divisor: 53 },
] as const;

const MAX_DYNAMIC_DURATION_SAMPLE_BUCKETS = 4096;

export const DYNAMIC_DURATION_SAMPLE_TAIL_AFTER = 5000;
export const DYNAMIC_DURATION_SAMPLE_TAIL_DIVISOR = 100;
export const DYNAMIC_DURATION_SAMPLE_RESET_MS = 60 * 60 * 1000; // 1 hour

const EXECUTION_DURATION_SAMPLE_PREFIX = '\0execution-metrics\0';

export type DurationSampler = {
	take: (executionType: string, callerFunctionId: string, functionId: string) => boolean;
	takeExecution: (executionType: string) => boolean;
	stop: () => void;
};

export const dynamicDurationSampleDivisor = (index: number): number => {
	for (const stage of DYNAMIC_DURATION_SAMPLE_STAGES) {
		if (index < stage.below) return stage.divisor;
	}

	return DYNAMIC_DURATION_SAMPLE_TAIL_DIVISOR;
};

export const shouldSampleDynamicDuration = (index: number): boolean => {
	return index % dynamicDurationSampleDivisor(index) === 0;
};

/** Stay in the tail stage so `% 100` remains exact after MAX_SAFE_INTEGER. */
export const nextDurationSampleIndex = (index: number): number => {
	if (index < Number.MAX_SAFE_INTEGER) return index + 1;

	return (
		DYNAMIC_DURATION_SAMPLE_TAIL_AFTER +
		((index - DYNAMIC_DURATION_SAMPLE_TAIL_AFTER + 1) % DYNAMIC_DURATION_SAMPLE_TAIL_DIVISOR)
	);
};

export const createDynamicDurationSampleBuckets = (options: {
	nowMs: () => number;
	maxBuckets?: number;
	resetMs?: number;
}): DurationSampler => {
	const functionBuckets = new Map<string, number>();
	const executionBuckets = new Map<string, number>();
	const maxBuckets = options.maxBuckets ?? MAX_DYNAMIC_DURATION_SAMPLE_BUCKETS;
	const resetMs = options.resetMs ?? DYNAMIC_DURATION_SAMPLE_RESET_MS;

	let lastResetAtMs = options.nowMs();
	let stopped = false;

	const reset = () => {
		functionBuckets.clear();
		executionBuckets.clear();
		lastResetAtMs = options.nowMs();
	};

	const resetTimer = setInterval(reset, resetMs);

	// Unref: the hourly reset must not keep a process alive after the host is done.
	resetTimer.unref?.();

	const takeKey = (buckets: Map<string, number>, key: string): boolean => {
		if (options.nowMs() - lastResetAtMs >= resetMs) reset();

		const existing = buckets.get(key);

		if (existing !== undefined) {
			buckets.delete(key);
			buckets.set(key, nextDurationSampleIndex(existing));
			return shouldSampleDynamicDuration(existing);
		}

		while (buckets.size >= maxBuckets) {
			const oldest = buckets.keys().next().value;
			if (oldest === undefined) break;
			buckets.delete(oldest);
		}

		buckets.set(key, nextDurationSampleIndex(0));
		return shouldSampleDynamicDuration(0);
	};

	return {
		take: (executionType, callerFunctionId, functionId) =>
			takeKey(functionBuckets, `${executionType}\0${callerFunctionId}\0${functionId}`),
		takeExecution: (executionType) =>
			takeKey(executionBuckets, `${EXECUTION_DURATION_SAMPLE_PREFIX}${executionType}`),
		stop: () => {
			if (stopped) return;
			stopped = true;
			clearInterval(resetTimer);
		},
	};
};
