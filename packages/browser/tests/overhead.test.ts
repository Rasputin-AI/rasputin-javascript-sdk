import { describe, expect, test } from 'bun:test';
import { getBrowserRuntimeState } from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadInstrumented,
	startRuntime,
	waitForSettling,
	withClick,
} from './helpers.ts';

const median = (samples: number[]) => {
	const sorted = [...samples].sort((left, right) => left - right);
	const mid = Math.floor(sorted.length / 2);
	return sorted[mid] ?? 0;
};

const perCallNs = (run: () => void, iterations: number) => {
	for (let index = 0; index < 200; index++) run();
	const samples: number[] = [];
	for (let sample = 0; sample < 7; sample++) {
		const started = performance.now();
		for (let index = 0; index < iterations; index++) run();
		samples.push(((performance.now() - started) * 1_000_000) / iterations);
	}
	return median(samples);
};

describe('browser overhead', () => {
	test(
		'structure-only per-call cost stays in the microsecond range',
		() => {
			startRuntime({ captureMode: 'structure', settlingMs: 5 });
			const nop = expectFunction(
				loadInstrumented(`function nop(){ return 1 }`, 'cost-nop.js', 'nop'),
			);
			const ns = perCallNs(() => {
				nop();
			}, 8_000);
			expect(ns).toBeGreaterThan(0);
			expect(ns).toBeLessThan(200_000);
			console.log(`structure-only per-call median: ${ns.toFixed(0)} ns`);
		},
		{ timeout: 20_000 },
	);

	test(
		'small primitive values stay in the microsecond range',
		() => {
			startRuntime({ captureMode: 'values', settlingMs: 5 });
			const add = expectFunction(
				loadInstrumented(`function add(a, b){ return a + b }`, 'cost-add.js', 'add'),
			);
			const ns = perCallNs(() => {
				add(1, 2);
			}, 8_000);
			expect(ns).toBeLessThan(200_000);
			console.log(`small-values per-call median: ${ns.toFixed(0)} ns`);
		},
		{ timeout: 20_000 },
	);

	test('successful executions discard values and memory plateaus', async () => {
		startRuntime({ captureMode: 'values', settlingMs: 10, maxRecentExecutions: 20 });
		const work = expectFunction(
			loadInstrumented(`function work(n){ return n + 1 }`, 'cost-memory.js', 'work'),
		);
		for (let index = 0; index < 80; index++) {
			withClick(() => work(index));
			await waitForSettling(15);
		}
		const state = getBrowserRuntimeState();
		expect(state.open).toHaveLength(0);
		expect(state.stats.successfulExecutionsDiscarded).toBe(80);
		expect(state.recent.length).toBeLessThanOrEqual(20);
		expect(state.stats.activeEstimatedBytes).toBe(0);
		expect(state.snapshots).toHaveLength(0);
		console.log(
			`after 80 successes: recent=${state.recent.length} liveBytes=${state.stats.activeEstimatedBytes} peakBytes=${state.stats.peakActiveEstimatedBytes}`,
		);
	});
});
