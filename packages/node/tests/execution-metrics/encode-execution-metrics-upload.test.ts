import { describe, expect, test } from 'bun:test';
import { type ExecutionMetricsBatch, FUNCTION_METRICS_MINUTE_MS } from '@rasputin-ai/core';
import { encodeExecutionMetricsUploads } from '../../src/execution-metrics/encode-execution-metrics-upload';
import {
	createExecutionMetricsCollector,
	type ExecutionMetricsClock,
} from '../../src/execution-metrics/execution-metrics-collector';
import { createExecutionMetricsExporter } from '../../src/execution-metrics/execution-metrics-exporter';

const PRODUCER_ID = '00000000-0000-4000-8000-000000000001';
const START_MS = Date.parse('2026-11-01T00:00:00.000Z');
const LONG = 'http:GET:/orders/:id';
const HEALTH = 'http:GET:/health';

const useClock = () => {
	let wall = START_MS;
	let mono = 0n;
	const clock: ExecutionMetricsClock = {
		monotonicNs: () => mono,
		wallTimeMs: () => wall,
	};
	return {
		clock,
		now: () => wall,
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

const bodyOf = (bytes: Uint8Array): ExecutionMetricsBatch =>
	JSON.parse(new TextDecoder().decode(bytes));

const finishHttp = (collector: ReturnType<typeof collectorFor>, key: string, failed = false) => {
	const state = collector.createState();
	collector.finishExecution(state, { key, failed, measure: false });
};

describe('encodeExecutionMetricsUploads', () => {
	test('drops an expired start instead of expiring a fresh completion batch', async () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const long = collector.createState();
		time.advance(12 * FUNCTION_METRICS_MINUTE_MS);
		collector.finishExecution(long, { key: LONG, failed: false, measure: false });
		finishHttp(collector, HEALTH);

		const batches = collector.drain({ flushAll: true });
		const nowMs = time.now();
		const uploads = await encodeExecutionMetricsUploads(batches, { nowMs });

		expect(uploads.length).toBeGreaterThan(0);
		expect(uploads.every((upload) => upload.expiresAtMs > nowMs)).toBe(true);

		const bodies = uploads.map((upload) => bodyOf(upload.decodedBytes));
		const keys = bodies.flatMap((batch) =>
			batch.execution_types.map((entry) => entry.execution_key),
		);
		expect(keys.sort()).toEqual([HEALTH, LONG].sort());
		expect(
			bodies.flatMap((batch) => batch.minutes.map((minute) => minute.bucket_start)),
		).not.toContain('2026-11-01T00:00:00.000Z');

		const rowFor = (key: string) => {
			for (const batch of bodies) {
				const index = batch.execution_types.findIndex((entry) => entry.execution_key === key);
				if (index < 0) continue;
				const row = batch.minutes.find((minute) => minute.execution_type_index === index);
				if (row) return row;
			}
			return undefined;
		};
		expect(rowFor(HEALTH)).toMatchObject({
			started_executions: 1,
			completed_executions: 1,
		});
		expect(rowFor(LONG)).toMatchObject({
			started_executions: 0,
			completed_executions: 1,
		});
		expect(bodies.some((batch) => batch.coverage.dropped_late_completion > 0)).toBe(true);
	});
});

describe('execution metrics exporter', () => {
	test('a 12-minute HTTP start does not block a fresh /health upload', async () => {
		const time = useClock();
		const collector = collectorFor(time.clock);
		const long = collector.createState();
		time.advance(12 * FUNCTION_METRICS_MINUTE_MS);
		collector.finishExecution(long, { key: LONG, failed: false, measure: false });
		finishHttp(collector, HEALTH);

		const posted: ExecutionMetricsBatch[] = [];
		const exporter = createExecutionMetricsExporter({
			collector,
			url: 'http://rasputin.test/ingest/executionMetrics',
			ingestToken: 'rdn_test',
			fetch: async (_input, init) => {
				const raw = init?.body;
				if (raw instanceof Uint8Array) {
					posted.push(bodyOf(raw));
				} else if (typeof raw === 'string') {
					posted.push(JSON.parse(raw));
				}
				return new Response(null, { status: 204 });
			},
			nowMs: time.now,
			random: () => 0,
			scheduleMs: 60_000,
		});
		await exporter.flush(1_000);
		expect(posted.length).toBeGreaterThan(0);
		expect(exporter.getStats().sent).toBeGreaterThan(0);
		expect(
			posted.some((batch) => batch.execution_types.some((entry) => entry.execution_key === HEALTH)),
		).toBe(true);
		await exporter.close();
	});
});
