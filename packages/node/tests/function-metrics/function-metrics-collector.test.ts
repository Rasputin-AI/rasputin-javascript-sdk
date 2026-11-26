import { describe, expect, test } from 'bun:test';
import {
	durationHistogramBucket,
	type FunctionMetricsBatch,
	type FunctionMetricsDeclaration,
	functionMetricsTraceDeclaration,
	validateFunctionMetricsBatch,
} from '@rasputin-ai/core';
import {
	createFunctionMetricsCollector,
	type FunctionMetricsClock,
	type FunctionMetricsCollector,
} from '../../src/function-metrics/function-metrics-collector';
import { shouldSampleDynamicDuration } from '../../src/runtime-timing/dynamic-duration-sampling';

const PRODUCER_ID = '00000000-0000-4000-8000-000000000001';
const START_MS = Date.parse('2026-11-01T00:00:00.000Z');

const declarationFor = (runtimeId: string): FunctionMetricsDeclaration =>
	functionMetricsTraceDeclaration({ runtimeId });

const useClock = () => {
	let wall = START_MS;
	let mono = 0n;
	const clock: FunctionMetricsClock = {
		monotonicNs: () => mono,
		wallTimeMs: () => wall,
	};

	return {
		clock,
		wall: () => wall,
		advance(milliseconds: number) {
			wall += milliseconds;
			mono += BigInt(milliseconds) * 1_000_000n;
		},
		jumpWall(milliseconds: number) {
			wall += milliseconds;
		},
		setMono(nanoseconds: bigint) {
			mono = nanoseconds;
		},
	};
};

const collectorFor = (
	clock: FunctionMetricsClock,
	extra: {
		limits?: Parameters<typeof createFunctionMetricsCollector>[0]['limits'];
		batchId?: () => string;
		sampledMeasurementFormat?: boolean;
	} = {},
): FunctionMetricsCollector =>
	createFunctionMetricsCollector({
		environment: 'local',

		release: 'abcdef1',
		producerId: PRODUCER_ID,
		clock,
		batchId: extra.batchId ?? (() => '00000000-0000-4000-8000-000000000002'),
		limits: extra.limits,
		sampledMeasurementFormat: extra.sampledMeasurementFormat,
	});

const runCall = (
	collector: FunctionMetricsCollector,
	runtimeId: string,
	executionKey = 'job:billing',
	failed = false,
) => {
	const call = collector.beginCall({
		declaration: declarationFor(runtimeId),
		executionKey,
	});
	collector.completeCall(call, failed);
	return call;
};

const rowsOf = (batches: FunctionMetricsBatch[]) => batches.flatMap((batch) => batch.minutes);

const accept = (batch: FunctionMetricsBatch, observedAtMs: number) => {
	const result = validateFunctionMetricsBatch(batch, {
		observedAt: new Date(observedAtMs),
		decodedByteLength: 128,
	});
	expect(result.ok).toBe(true);
};

describe('function metrics collector', () => {
	test('counts a call and records a zero duration', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		runCall(collector, 'rf_payment');
		const batches = collector.drain({ flushAll: true });
		const row = rowsOf(batches)[0];

		expect(row).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			failed_calls: 0,
			duration_sample_count: 1,
			duration_sample_sum_us: 0,
			duration_sample_min_us: 0,
			duration_sample_max_us: 0,
			duration_histogram: [[0, 1]],
			invalid_timing_count: 0,
		});
		expect(batches[0]?.measurement_format).toBe('timing_full_v1');
		expect(batches[0]?.functions[0]?.runtime_id).toBe('rf_payment');
		expect(batches[0]?.execution_types[0]?.execution_key).toBe('job:billing');
		if (batches[0]) accept(batches[0], time.wall());
	});

	test('full timing records every completion and a zero duration', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		runCall(collector, 'rf_payment');
		const timed = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: 'job:billing',
		});
		time.advance(2);
		collector.completeCall(timed, false);
		const row = rowsOf(collector.drain({ flushAll: true }))[0];

		expect(row?.duration_sample_count).toBe(2);
		expect(row?.invalid_timing_count).toBe(0);
		expect(row?.duration_histogram.reduce((sum, cell) => sum + cell[1], 0)).toBe(2);
		expect(row?.duration_histogram.some((cell) => cell[0] === 0)).toBe(true);
		const secondBucket = durationHistogramBucket(2_000);
		expect(row?.duration_histogram.some((cell) => cell[0] === secondBucket)).toBe(true);
	});

	test('every completion is timed', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		for (let index = 0; index < 16; index += 1) runCall(collector, 'rf_payment');
		const row = rowsOf(collector.drain({ flushAll: true }))[0];

		expect(row?.started_calls).toBe(16);
		expect(row?.completed_calls).toBe(16);
		expect(row?.duration_sample_count).toBe(16);
		expect(row?.invalid_timing_count).toBe(0);
	});

	test('dynamic duration sampling counts every call and times a subset', () => {
		const time = useClock();
		const collector = collectorFor(time.clock, { sampledMeasurementFormat: true });
		for (let index = 0; index < 16; index += 1) {
			const measure = shouldSampleDynamicDuration(index);
			collector.completeCall(
				collector.beginCall({
					declaration: declarationFor('rf_payment'),
					executionKey: 'job:billing',
					measure,
				}),
				index === 3,
			);
			time.advance(1);
		}
		const batches = collector.drain({ flushAll: true });
		const row = rowsOf(batches)[0];

		expect(batches[0]?.measurement_format).toBe('timing_sampled_v1');
		expect(row?.started_calls).toBe(16);
		expect(row?.completed_calls).toBe(16);
		expect(row?.failed_calls).toBe(1);
		expect(row?.duration_sample_count).toBeLessThan(16);
		expect(row?.duration_sample_count).toBeGreaterThan(0);
		expect(row?.invalid_timing_count).toBe(0);
		expect(row?.duration_histogram.reduce((sum, cell) => sum + cell[1], 0)).toBe(
			row?.duration_sample_count,
		);
		if (batches[0]) accept(batches[0], time.wall());
	});

	test('unmeasured sampled calls do not contribute duration statistics', () => {
		const time = useClock();
		const collector = collectorFor(time.clock, { sampledMeasurementFormat: true });
		for (let index = 0; index < 12; index += 1) {
			const call = collector.beginCall({
				declaration: declarationFor('rf_payment'),
				executionKey: 'job:billing',
				measure: shouldSampleDynamicDuration(index),
			});
			time.advance(5);
			collector.completeCall(call, false);
		}
		const row = rowsOf(collector.drain({ flushAll: true }))[0];
		expect(row?.started_calls).toBe(12);
		expect(row?.completed_calls).toBe(12);
		expect(row?.duration_sample_count).toBe(11);
		expect(row?.invalid_timing_count).toBe(0);
		expect(row?.duration_sample_sum_us).toBe(11 * 5_000);
		expect(row?.duration_sample_min_us).toBe(5_000);
		expect(row?.duration_sample_max_us).toBe(5_000);
	});

	test('sampled format records only supplied timings and keeps counts complete', () => {
		const time = useClock();
		const collector = collectorFor(time.clock, { sampledMeasurementFormat: true });
		for (let index = 0; index < 12; index += 1) {
			collector.completeCall(
				collector.beginCall({
					declaration: declarationFor('rf_payment'),
					executionKey: 'job:billing',
					measure: shouldSampleDynamicDuration(index),
				}),
				false,
			);
		}
		const first = rowsOf(collector.drain({ flushAll: true }))[0];
		expect(first?.started_calls).toBe(12);
		expect(first?.completed_calls).toBe(12);
		expect(first?.duration_sample_count).toBeLessThan(12);
		expect(first?.duration_sample_count).toBeGreaterThan(0);
		expect(first?.invalid_timing_count).toBe(0);
	});

	test('a backwards monotonic clock is invalid timing, not a negative sample', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const call = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: 'job:billing',
		});
		time.setMono(-1n);
		collector.completeCall(call, false);
		const row = rowsOf(collector.drain({ flushAll: true }))[0];

		expect(row?.completed_calls).toBe(1);
		expect(row?.duration_sample_count).toBe(0);
		expect(row?.invalid_timing_count).toBe(1);
	});

	test('entry and completion keep the minutes where they happened', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const call = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: 'job:billing',
		});
		time.advance(75_000);
		collector.completeCall(call, true);
		const rows = rowsOf(collector.drain({ flushAll: true }));

		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({ started_calls: 1, completed_calls: 0, failed_calls: 0 });
		expect(rows[1]).toMatchObject({ started_calls: 0, completed_calls: 1, failed_calls: 1 });
		expect(rows[0]?.bucket_start).toBe('2026-11-01T00:00:00.000Z');
		expect(rows[1]?.bucket_start).toBe('2026-11-01T00:01:00.000Z');
	});

	test('a wall-clock step moves the completion minute and keeps the monotonic duration', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const call = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: 'job:billing',
		});
		time.jumpWall(120_000);
		time.setMono(5_000_000n);
		collector.completeCall(call, false);
		const rows = rowsOf(collector.drain({ flushAll: true }));

		expect(rows[0]).toMatchObject({ started_calls: 1, completed_calls: 0 });
		expect(rows[1]).toMatchObject({
			started_calls: 0,
			completed_calls: 1,
			duration_sample_count: 1,
			duration_sample_sum_us: 5_000,
		});
		expect(rows[1]?.bucket_start).toBe('2026-11-01T00:02:00.000Z');
	});

	test('execution types and functions stay on separate series', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		runCall(collector, 'rf_payment', 'job:billing');
		runCall(collector, 'rf_payment', 'job:refund');
		runCall(collector, 'rf_receipt', 'job:billing');
		const batches = collector.drain({ flushAll: true });

		expect(batches[0]?.functions).toHaveLength(2);
		expect(batches[0]?.execution_types).toHaveLength(2);
		expect(rowsOf(batches)).toHaveLength(3);
	});

	test('overlapping calls complete independently', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const first = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: 'job:billing',
		});
		const second = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: 'job:billing',
		});
		collector.completeCall(second, true);
		collector.completeCall(first, false);
		collector.completeCall(first, true);
		const row = rowsOf(collector.drain({ flushAll: true }))[0];

		expect(row).toMatchObject({ started_calls: 2, completed_calls: 2, failed_calls: 1 });
	});

	test('an unresolved execution type is skipped and not assigned later', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const skipped = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: undefined,
		});
		collector.completeCall(skipped, false);
		runCall(collector, 'rf_payment', 'job:billing');
		const batches = collector.drain({ flushAll: true });

		expect(batches[0]?.coverage.skipped_unresolved_execution_type).toBe(1);
		expect(rowsOf(batches)[0]?.started_calls).toBe(1);
	});

	test('budgets drop new work and leave what was already counted', () => {
		const time = useClock();
		const collector = collectorFor(time.clock, {
			limits: { maxActiveSeries: 1, maxQueuedMinutes: 1, maxStateBytes: 16 * 1024 * 1024 },
		});
		runCall(collector, 'rf_payment');
		const dropped = collector.beginCall({
			declaration: declarationFor('rf_receipt'),
			executionKey: 'job:billing',
		});
		expect(dropped).toBeUndefined();

		time.advance(60_000);
		runCall(collector, 'rf_payment');
		time.advance(60_000);
		runCall(collector, 'rf_payment');
		const batches = collector.drain({ flushAll: true });
		const coverage = batches[0]?.coverage;

		expect(coverage?.dropped_active_series).toBe(1);
		expect(coverage?.dropped_queue_budget).toBeGreaterThan(0);
		expect(rowsOf(batches).some((row) => row.started_calls > 0)).toBe(true);
		expect(collector.drain({ flushAll: true })).toEqual([]);
	});

	test('a byte budget refuses a new series', () => {
		const time = useClock();
		const collector = collectorFor(time.clock, { limits: { maxStateBytes: 1 } });
		expect(runCall(collector, 'rf_payment')).toBeUndefined();
		const batches = collector.drain({ flushAll: true });

		expect(batches[0]?.minutes).toEqual([]);
		expect(batches[0]?.coverage.dropped_byte_budget).toBeGreaterThan(0);
	});

	test('minute rows split into batches that stay inside the row cap', () => {
		const time = useClock();
		let nextId = 3;
		const collector = collectorFor(time.clock, {
			limits: { maxMinuteRows: 1 },
			batchId: () => {
				nextId += 1;
				return `00000000-0000-4000-8000-00000000000${nextId}`;
			},
		});
		runCall(collector, 'rf_payment', 'job:billing');
		runCall(collector, 'rf_payment', 'job:refund');
		const batches = collector.drain({ flushAll: true });

		expect(batches).toHaveLength(2);
		expect(batches[0]?.minutes).toHaveLength(1);
		expect(batches[1]?.minutes).toHaveLength(1);
		expect(batches[1]?.coverage.dropped_active_series).toBe(0);
		for (const batch of batches) accept(batch, time.wall());
	});

	test('sealing keeps accumulated rows and refuses later calls', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		runCall(collector, 'rf_payment');
		collector.seal();
		expect(runCall(collector, 'rf_payment')).toBeUndefined();
		const batches = collector.drain();

		expect(rowsOf(batches)[0]?.started_calls).toBe(1);
		expect(batches[0]?.coverage.dropped_unexportable).toBe(1);
	});

	test('flush exports the current minute without closing it', () => {
		const time = useClock();
		let next = 2;
		const collector = collectorFor(time.clock, {
			batchId: () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
		});
		runCall(collector, 'rf_payment');
		const first = collector.drain({ flushAll: true });
		runCall(collector, 'rf_payment');
		runCall(collector, 'rf_payment');
		const second = collector.drain({ flushAll: true });
		const empty = collector.drain({ flushAll: true });

		expect(rowsOf(first)[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			failed_calls: 0,
		});
		expect(rowsOf(second)[0]).toMatchObject({
			started_calls: 2,
			completed_calls: 2,
			failed_calls: 0,
		});
		expect(first[0]?.batch_id).not.toBe(second[0]?.batch_id);
		expect(first[0]?.minutes[0]?.bucket_start).toBe(second[0]?.minutes[0]?.bucket_start);
		expect(empty).toEqual([]);
		if (first[0]) accept(first[0], time.wall());
		if (second[0]) accept(second[0], time.wall());
	});

	test('a call that spans a flush completes once', () => {
		const time = useClock();
		let next = 2;
		const collector = collectorFor(time.clock, {
			batchId: () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
		});
		const call = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: 'job:billing',
		});
		const first = collector.drain({ flushAll: true });
		collector.completeCall(call, false);
		collector.completeCall(call, true);
		const second = collector.drain({ flushAll: true });

		expect(rowsOf(first)[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 0,
			failed_calls: 0,
		});
		expect(rowsOf(second)[0]).toMatchObject({
			started_calls: 0,
			completed_calls: 1,
			failed_calls: 0,
		});
		expect(first[0]?.batch_id).not.toBe(second[0]?.batch_id);
	});

	test('minute rollover does not resend a flushed execution key with zero counts', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		runCall(collector, 'rf_payment', 'job:billing');
		expect(collector.drain({ flushAll: true })[0]?.execution_types).toEqual([
			{ execution_key: 'job:billing' },
		]);

		runCall(collector, 'rf_payment', 'job:refund');
		time.advance(60_000);
		const rotated = collector.drain();
		expect(rotated[0]?.execution_types).toEqual([{ execution_key: 'job:refund' }]);
		expect(rowsOf(rotated)[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			failed_calls: 0,
		});
	});

	test('drain without flushAll keeps the current minute open', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		runCall(collector, 'rf_payment');
		expect(collector.drain()).toEqual([]);

		time.advance(60_000);
		const rotated = collector.drain();
		expect(rowsOf(rotated)[0]).toMatchObject({ started_calls: 1, completed_calls: 1 });

		runCall(collector, 'rf_payment');
		const live = collector.drain({ flushAll: true });
		expect(rowsOf(live)[0]).toMatchObject({ started_calls: 1, completed_calls: 1 });
		expect(rowsOf(live)[0]?.bucket_start).toBe('2026-11-01T00:01:00.000Z');
	});

	test('a completion after seal is late and does not count', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const call = collector.beginCall({
			declaration: declarationFor('rf_payment'),
			executionKey: 'job:billing',
		});
		collector.seal();
		collector.completeCall(call, false);
		const batches = collector.drain();

		expect(rowsOf(batches)[0]).toMatchObject({ started_calls: 1, completed_calls: 0 });
		expect(batches[0]?.coverage.dropped_late_completion).toBe(1);
	});

	test('a wall-clock rewind into a closed minute is late', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		runCall(collector, 'rf_payment');
		time.advance(60_000);
		expect(rowsOf(collector.drain())[0]?.started_calls).toBe(1);

		time.jumpWall(-90_000);
		expect(runCall(collector, 'rf_payment')).toBeUndefined();
		const batches = collector.drain({ flushAll: true });
		expect(batches[0]?.coverage.dropped_late_completion).toBe(1);
		expect(rowsOf(batches)).toEqual([]);
	});
});
