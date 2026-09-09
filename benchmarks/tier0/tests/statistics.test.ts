import { describe, expect, test } from 'bun:test';
import {
	bootstrapMedianRatio,
	bootstrapSlope,
	bootstrapSlopeDifference,
	median,
} from '../statistics.ts';

const noisy = (center: number, count: number, seed: number, spread = 0.05) => {
	let state = seed;
	return Array.from({ length: count }, () => {
		state = (state * 1103515245 + 12345) % 2 ** 31;
		return center * (1 + spread * ((state / 2 ** 31) * 2 - 1));
	});
};

describe('median', () => {
	test('averages the middle pair for even counts', () => {
		expect(median([4, 1, 3, 2])).toBe(2.5);
		expect(median([9, 1, 5])).toBe(5);
	});

	test('rejects empty samples', () => {
		expect(() => median([])).toThrow();
	});
});

describe('bootstrapMedianRatio', () => {
	test('covers 1 when both arms come from the same distribution', () => {
		const ratio = bootstrapMedianRatio(noisy(100, 40, 7), noisy(100, 40, 11), 1);
		expect(ratio.lower99).toBeLessThan(1);
		expect(ratio.upper99).toBeGreaterThan(1);
	});

	test('excludes 1.15 for a clean 1.5x shift', () => {
		const ratio = bootstrapMedianRatio(noisy(100, 40, 7), noisy(150, 40, 11), 1);
		expect(ratio.estimate).toBeCloseTo(1.5, 1);
		expect(ratio.lower99).toBeGreaterThan(1.15);
	});

	test('is deterministic for a fixed seed', () => {
		const first = bootstrapMedianRatio(noisy(100, 40, 7), noisy(120, 40, 11), 42);
		const second = bootstrapMedianRatio(noisy(100, 40, 7), noisy(120, 40, 11), 42);
		expect(first).toEqual(second);
	});

	test('a quarter of the batches being 4x outliers does not move the median ratio off 1', () => {
		const spiky = bootstrapMedianRatio(
			noisy(100, 40, 7),
			[...noisy(100, 30, 11), ...noisy(400, 10, 13)],
			1,
		);
		expect(spiky.estimate).toBeCloseTo(1, 1);
		expect(spiky.lower99).toBeLessThan(1);
		expect(spiky.upper99).toBeGreaterThan(1);
	});
});

describe('bootstrapSlope', () => {
	const sweep = (exponent: number, seed: number) =>
		[10, 100, 1000].map((x, index) => ({ x, samples: noisy(x ** exponent, 20, seed + index) }));

	test('recovers a linear exponent', () => {
		const slope = bootstrapSlope(sweep(1, 3), 1);
		expect(slope.estimate).toBeCloseTo(1, 1);
		expect(slope.lower99).toBeLessThanOrEqual(1);
		expect(slope.upper99).toBeGreaterThanOrEqual(1);
	});

	test('recovers a quadratic exponent', () => {
		expect(bootstrapSlope(sweep(2, 5), 1).estimate).toBeCloseTo(2, 1);
	});

	test('difference interval excludes 0.1 when the exponent rises by one', () => {
		const difference = bootstrapSlopeDifference(sweep(1, 3), sweep(2, 5), 1);
		expect(difference.estimate).toBeCloseTo(1, 1);
		expect(difference.lower99).toBeGreaterThan(0.1);
	});

	test('difference interval covers 0 for identical exponents', () => {
		const difference = bootstrapSlopeDifference(sweep(1, 3), sweep(1, 17), 1);
		expect(difference.lower99).toBeLessThan(0);
		expect(difference.upper99).toBeGreaterThan(0);
	});
});
