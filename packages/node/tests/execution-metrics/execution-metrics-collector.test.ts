import { describe, expect, test } from 'bun:test';
import { FUNCTION_METRICS_MINUTE_MS } from '@rasputin-ai/core';
import {
	createExecutionMetricsCollector,
	type ExecutionMetricsClock,
	type ExecutionMetricsCollector,
} from '../../src/execution-metrics/execution-metrics-collector';

const PRODUCER_ID = '00000000-0000-4000-8000-000000000001';
const START_MS = Date.parse('2026-11-01T00:00:00.000Z');
const SKIPPED = 'http:GET:/skip/fixed';
const FINAL = 'http:GET:/skip/:id';

const useClock = () => {
	let wall = START_MS;
	let mono = 0n;
	const clock: ExecutionMetricsClock = {
		monotonicNs: () => mono,
		wallTimeMs: () => wall,
	};
	return {
		clock,
		advance(milliseconds: number) {
			wall += milliseconds;
			mono += BigInt(milliseconds) * 1_000_000n;
		},
	};
};

const collectorFor = (clock: ExecutionMetricsClock) =>
	createExecutionMetricsCollector({
		environment: 'local',
		release: 'abcdef0',
		producerId: PRODUCER_ID,
		clock,
		batchId: () => '00000000-0000-4000-8000-000000000002',
	});

const finishOnce = (
	collector: ExecutionMetricsCollector,
	key: string | undefined,
	failed = false,
	startedNs = 0n,
	endedNs = 5_000_000n,
) => {
	const state = collector.createState();
	collector.finishExecution(state, { key, failed, measure: true, startedNs, endedNs });
	return state;
};

const totalsFor = (collector: ExecutionMetricsCollector, key: string) => {
	const batches = collector.drain({ flushAll: true });
	let started = 0;
	let completed = 0;
	let failed = 0;
	let samples = 0;
	const minutes: string[] = [];
	for (const batch of batches) {
		const index = batch.execution_types.findIndex((entry) => entry.execution_key === key);
		if (index < 0) continue;
		for (const minute of batch.minutes) {
			if (minute.execution_type_index !== index) continue;
			started += minute.started_executions;
			completed += minute.completed_executions;
			failed += minute.failed_executions;
			samples += minute.duration_sample_count;
			minutes.push(minute.bucket_start);
		}
	}
	return { started, completed, failed, samples, minutes, keys: keysOfFrom(batches) };
};

const keysOfFrom = (batches: ReturnType<ExecutionMetricsCollector['drain']>): string[] =>
	batches.flatMap((batch) => batch.execution_types.map((entry) => entry.execution_key));

describe('execution metrics collector', () => {
	test('a route handoff records one start and completion under the final key', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const state = collector.createState();
		expect(collector.drain({ flushAll: true })).toEqual([]);
		collector.finishExecution(state, {
			key: FINAL,
			failed: true,
			measure: true,
			startedNs: 0n,
			endedNs: 5_000_000n,
		});
		const handed = totalsFor(collector, FINAL);
		expect(handed.keys).toEqual([FINAL]);
		expect(handed).toMatchObject({ started: 1, completed: 1, failed: 1, samples: 1 });
	});

	test('a flush during a handoff does not publish the skipped route', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		finishOnce(collector, SKIPPED);
		const handed = collector.createState();
		const during = collector.drain({ flushAll: true });
		expect(keysOfFrom(during)).toEqual([SKIPPED]);
		expect(during[0]?.minutes[0]).toMatchObject({
			started_executions: 1,
			completed_executions: 1,
			failed_executions: 0,
		});

		collector.finishExecution(handed, {
			key: FINAL,
			failed: true,
			measure: false,
		});
		const after = collector.drain({ flushAll: true });
		expect(keysOfFrom(after)).toEqual([FINAL]);
		expect(after[0]?.minutes[0]).toMatchObject({
			started_executions: 1,
			completed_executions: 1,
			failed_executions: 1,
		});
	});

	test('a handoff across a minute keeps the other request on the skipped route', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		finishOnce(collector, SKIPPED);
		const handed = collector.createState();
		time.advance(FUNCTION_METRICS_MINUTE_MS);
		collector.finishExecution(handed, { key: FINAL, failed: true, measure: false });

		const batches = collector.drain({ flushAll: true });
		expect(keysOfFrom(batches).sort()).toEqual([FINAL, SKIPPED].sort());
		const rowsFor = (key: string) => {
			const rows: Array<{
				bucket_start: string;
				started_executions: number;
				completed_executions: number;
				failed_executions: number;
			}> = [];
			for (const batch of batches) {
				const index = batch.execution_types.findIndex((entry) => entry.execution_key === key);
				if (index < 0) continue;
				for (const minute of batch.minutes) {
					if (minute.execution_type_index !== index) continue;
					rows.push({
						bucket_start: minute.bucket_start,
						started_executions: minute.started_executions,
						completed_executions: minute.completed_executions,
						failed_executions: minute.failed_executions,
					});
				}
			}
			return rows.sort((left, right) => left.bucket_start.localeCompare(right.bucket_start));
		};
		expect(rowsFor(SKIPPED)).toEqual([
			{
				bucket_start: '2026-11-01T00:00:00.000Z',
				started_executions: 1,
				completed_executions: 1,
				failed_executions: 0,
			},
		]);
		expect(rowsFor(FINAL)).toEqual([
			{
				bucket_start: '2026-11-01T00:00:00.000Z',
				started_executions: 1,
				completed_executions: 0,
				failed_executions: 0,
			},
			{
				bucket_start: '2026-11-01T00:01:00.000Z',
				started_executions: 0,
				completed_executions: 1,
				failed_executions: 1,
			},
		]);
	});

	test('a skipped route does not consume the last execution-type slot', () => {
		const time = useClock();
		const collector = createExecutionMetricsCollector({
			environment: 'local',
			release: 'abcdef0',
			producerId: PRODUCER_ID,
			clock: time.clock,
			batchId: () => '00000000-0000-4000-8000-000000000002',
			limits: { maxExecutionTypes: 1 },
		});
		const state = collector.createState();
		collector.finishExecution(state, { key: FINAL, failed: false, measure: false });
		const totals = totalsFor(collector, FINAL);
		expect(totals.keys).toEqual([FINAL]);
		expect(totals).toMatchObject({ started: 1, completed: 1, failed: 0 });
	});

	test('an unsupported final key does not count the skipped route', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const state = collector.createState();
		collector.finishExecution(state, {
			key: undefined,
			failed: false,
			measure: false,
		});
		expect(keysOfFrom(collector.drain({ flushAll: true }))).toEqual([]);
	});

	test('minute rollover does not resend a flushed key with zero counts', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		finishOnce(collector, SKIPPED);
		expect(keysOfFrom(collector.drain({ flushAll: true }))).toEqual([SKIPPED]);

		finishOnce(collector, FINAL);
		time.advance(FUNCTION_METRICS_MINUTE_MS);
		const rotated = collector.drain();
		expect(keysOfFrom(rotated)).toEqual([FINAL]);
		expect(rotated[0]?.minutes[0]).toMatchObject({
			started_executions: 1,
			completed_executions: 1,
			failed_executions: 0,
		});
	});

	test('a named job records start in the original minute once identity is known', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const state = collector.createState();
		collector.bindIdentity(state, 'job:billing');
		const live = collector.drain({ flushAll: true });
		expect(keysOfFrom(live)).toEqual(['job:billing']);
		expect(live[0]?.minutes[0]).toMatchObject({
			bucket_start: '2026-11-01T00:00:00.000Z',
			started_executions: 1,
			completed_executions: 0,
		});

		time.advance(FUNCTION_METRICS_MINUTE_MS);
		collector.finishExecution(state, {
			key: 'job:billing',
			failed: false,
			measure: true,
			startedNs: 0n,
			endedNs: BigInt(FUNCTION_METRICS_MINUTE_MS) * 1_000_000n + 5_000_000n,
		});
		const finished = collector.drain({ flushAll: true });
		expect(keysOfFrom(finished)).toEqual(['job:billing']);
		expect(finished[0]?.minutes[0]).toMatchObject({
			bucket_start: '2026-11-01T00:01:00.000Z',
			started_executions: 0,
			completed_executions: 1,
			failed_executions: 0,
		});
	});

	test('HTTP credits start to the original minute once the final route is known', () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const state = collector.createState();
		expect(collector.drain({ flushAll: true })).toEqual([]);
		time.advance(FUNCTION_METRICS_MINUTE_MS);
		collector.finishExecution(state, {
			key: FINAL,
			failed: false,
			measure: false,
		});
		const batches = collector.drain({ flushAll: true });
		expect(keysOfFrom(batches)).toEqual([FINAL]);
		const rows = batches.flatMap((batch) => batch.minutes);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			bucket_start: '2026-11-01T00:00:00.000Z',
			started_executions: 1,
			completed_executions: 0,
		});
		expect(rows[1]).toMatchObject({
			bucket_start: '2026-11-01T00:01:00.000Z',
			started_executions: 0,
			completed_executions: 1,
		});
	});
});
