import { describe, expect, test } from 'bun:test';
import {
	createDynamicDurationSampleBuckets,
	DYNAMIC_DURATION_SAMPLE_RESET_MS,
	DYNAMIC_DURATION_SAMPLE_TAIL_AFTER,
	DYNAMIC_DURATION_SAMPLE_TAIL_DIVISOR,
	dynamicDurationSampleDivisor,
	nextDurationSampleIndex,
	shouldSampleDynamicDuration,
} from '../../src/execution-recorder/dynamic-duration-sampling';

describe('dynamic duration sampling policy', () => {
	test('uses the specified divisor at every stage boundary', () => {
		expect(dynamicDurationSampleDivisor(0)).toBe(1);
		expect(dynamicDurationSampleDivisor(9)).toBe(1);
		expect(dynamicDurationSampleDivisor(10)).toBe(2);
		expect(dynamicDurationSampleDivisor(29)).toBe(2);
		expect(dynamicDurationSampleDivisor(30)).toBe(3);
		expect(dynamicDurationSampleDivisor(99)).toBe(3);
		expect(dynamicDurationSampleDivisor(100)).toBe(11);
		expect(dynamicDurationSampleDivisor(499)).toBe(11);
		expect(dynamicDurationSampleDivisor(500)).toBe(23);
		expect(dynamicDurationSampleDivisor(999)).toBe(23);
		expect(dynamicDurationSampleDivisor(1000)).toBe(53);
		expect(dynamicDurationSampleDivisor(4999)).toBe(53);
		expect(dynamicDurationSampleDivisor(5000)).toBe(100);
		expect(dynamicDurationSampleDivisor(DYNAMIC_DURATION_SAMPLE_TAIL_AFTER)).toBe(
			DYNAMIC_DURATION_SAMPLE_TAIL_DIVISOR,
		);
	});

	test('selects when the zero-based index is divisible by the stage divisor', () => {
		const expected: Array<[number, boolean]> = [
			[0, true],
			[9, true],
			[10, true],
			[11, false],
			[29, false],
			[30, true],
			[31, false],
			[99, true],
			[100, false],
			[110, true],
			[499, false],
			[500, false],
			[506, true],
			[999, false],
			[1000, false],
			[1007, true],
			[4999, false],
			[5000, true],
			[5047, false],
			[5100, true],
		];
		for (const [index, sampled] of expected) {
			expect(shouldSampleDynamicDuration(index)).toBe(sampled);
			expect(shouldSampleDynamicDuration(index)).toBe(
				index % dynamicDurationSampleDivisor(index) === 0,
			);
		}
	});

	test('wraps a long-running counter into the tail stage as a safe integer', () => {
		const wrapped = nextDurationSampleIndex(Number.MAX_SAFE_INTEGER);
		expect(Number.isSafeInteger(wrapped)).toBe(true);
		expect(wrapped).toBeGreaterThanOrEqual(DYNAMIC_DURATION_SAMPLE_TAIL_AFTER);
		expect(wrapped).toBeLessThan(
			DYNAMIC_DURATION_SAMPLE_TAIL_AFTER + DYNAMIC_DURATION_SAMPLE_TAIL_DIVISOR,
		);
		expect(dynamicDurationSampleDivisor(wrapped)).toBe(DYNAMIC_DURATION_SAMPLE_TAIL_DIVISOR);
		expect(nextDurationSampleIndex(wrapped)).toBe(wrapped + 1);
		expect(shouldSampleDynamicDuration(wrapped)).toBe(
			wrapped % DYNAMIC_DURATION_SAMPLE_TAIL_DIVISOR === 0,
		);
	});

	test('tracks progress independently per function, caller, and execution type', () => {
		const buckets = createDynamicDurationSampleBuckets({ nowMs: () => 0, maxBuckets: 8 });
		try {
			for (let index = 0; index < 11; index++) buckets.take('job:a', 'callerA', 'fn');
			expect(buckets.take('job:a', 'callerA', 'fn')).toBe(false);
			expect(buckets.take('job:a', 'callerB', 'fn')).toBe(true);
			expect(buckets.take('job:b', 'callerA', 'fn')).toBe(true);
			expect(buckets.take('job:a', 'callerA', 'other')).toBe(true);
		} finally {
			buckets.stop();
		}
	});

	test('clears every bucket after an hour', () => {
		let now = 0;
		const buckets = createDynamicDurationSampleBuckets({ nowMs: () => now });
		try {
			for (let index = 0; index < 11; index++) buckets.take('job:a', '', 'fn');
			expect(buckets.take('job:a', '', 'fn')).toBe(false);
			now += DYNAMIC_DURATION_SAMPLE_RESET_MS;
			expect(buckets.take('job:a', '', 'fn')).toBe(true);
		} finally {
			buckets.stop();
		}
	});

	test('evicts the oldest sampling bucket once the map is full', () => {
		const buckets = createDynamicDurationSampleBuckets({ nowMs: () => 0, maxBuckets: 2 });
		try {
			for (let index = 0; index < 11; index++) buckets.take('job:a', '', 'keep');
			buckets.take('job:a', '', 'mid');
			buckets.take('job:a', '', 'new');
			expect(buckets.take('job:a', '', 'keep')).toBe(true);
		} finally {
			buckets.stop();
		}
	});
});
