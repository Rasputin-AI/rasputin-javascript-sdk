import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
	type FunctionMetricsBatch,
	functionMetricsTraceDeclaration,
	type TransportFetch,
	validateFunctionMetricsBatch,
} from '@rasputin-ai/core';
import { encodeFunctionMetricsUploads } from '../../src/function-metrics/encode-function-metrics-upload';
import { createFunctionMetricsCollector } from '../../src/function-metrics/function-metrics-collector';
import { createFunctionMetricsExporter } from '../../src/function-metrics/function-metrics-exporter';
import { sendFunctionMetricsBatch } from '../../src/function-metrics/send-function-metrics-batch';

const START_MS = Date.parse('2026-11-01T00:00:00.000Z');
const PRODUCER_ID = '00000000-0000-4000-8000-000000000001';
const FIXTURE = join(
	import.meta.dir,
	'../../../core/fixtures/function-metrics/valid-timing-full.json',
);

const fixtureBatch = (): FunctionMetricsBatch => {
	const parsed: unknown = JSON.parse(readFileSync(FIXTURE, 'utf8'));
	const validated = validateFunctionMetricsBatch(parsed, {
		observedAt: new Date('2026-11-01T12:34:30.000Z'),
		decodedByteLength: 2048,
	});
	if (!validated.ok) throw new Error('invalid golden fixture');
	return validated.batch;
};

const decodedBody = (body: string | Uint8Array, gzip: boolean): string => {
	if (!gzip) return typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
	const bytes = typeof body === 'string' ? Buffer.from(body) : body;
	return gunzipSync(bytes).toString('utf8');
};

const firstUpload = async (batch: FunctionMetricsBatch, nowMs: number) => {
	const uploads = await encodeFunctionMetricsUploads([batch], { nowMs });
	const upload = uploads[0];
	if (!upload) throw new Error('missing upload');
	return upload;
};

afterEach(() => {
	Reflect.deleteProperty(globalThis, Symbol.for('rasputin.functionMetrics.runtime.v1'));
});

describe('encodeFunctionMetricsUploads', () => {
	test('retries keep the same decoded bytes and batch id', async () => {
		const nowMs = Date.parse('2026-11-01T12:34:30.000Z');
		const first = await firstUpload(fixtureBatch(), nowMs);
		const second = await firstUpload(fixtureBatch(), nowMs);
		expect(second.batchId).toBe(first.batchId);
		expect(second.decodedBytes).toEqual(first.decodedBytes);
	});

	test('splits an oversized batch and drops a single row that cannot fit', async () => {
		const source = fixtureBatch();
		const stable = source.functions[0];
		const minute = source.minutes[0];
		if (stable?.descriptor.identity_kind !== 'stable' || !minute) {
			throw new Error('expected a stable declaration');
		}
		const firstFn = {
			...stable,
			runtime_id: 'rf_left',
			descriptor: { ...stable.descriptor, path: 'x'.repeat(1_200_000) },
		};
		const secondFn = {
			...stable,
			runtime_id: 'rf_right',
			descriptor: { ...stable.descriptor, path: 'z'.repeat(1_200_000) },
		};
		const combined: FunctionMetricsBatch = {
			...source,
			functions: [firstFn, secondFn],
			minutes: [
				{ ...minute, function_index: 0, started_calls: 1, completed_calls: 1, failed_calls: 0 },
				{
					...minute,
					function_index: 1,
					bucket_start: '2026-11-01T12:35:00.000Z',
					started_calls: 2,
					completed_calls: 2,
					failed_calls: 0,
				},
			],
			coverage: {
				...source.coverage,
				covered_bucket_starts: ['2026-11-01T12:34:00.000Z', '2026-11-01T12:35:00.000Z'],
			},
		};
		const split = await encodeFunctionMetricsUploads([combined], {
			nowMs: Date.parse('2026-11-01T12:36:00.000Z'),
		});
		expect(split.length).toBe(2);
		expect(split[0]?.batchId).toBe(source.batch_id);
		expect(split[1]?.batchId).not.toBe(source.batch_id);

		const oversized: FunctionMetricsBatch = {
			...source,
			functions: [{ ...stable, descriptor: { ...stable.descriptor, path: 'y'.repeat(2_100_000) } }],
			minutes: [{ ...minute, started_calls: 1, completed_calls: 1, failed_calls: 0 }],
		};
		expect(
			await encodeFunctionMetricsUploads([oversized], {
				nowMs: Date.parse('2026-11-01T12:34:30.000Z'),
			}),
		).toEqual([]);
	});

	test('gzips decoded payloads above the threshold', async () => {
		const source = fixtureBatch();
		const stable = source.functions[0];
		if (stable?.descriptor.identity_kind !== 'stable') {
			throw new Error('expected a stable declaration');
		}
		const padded: FunctionMetricsBatch = {
			...source,
			functions: [{ ...stable, descriptor: { ...stable.descriptor, path: 'p'.repeat(40_000) } }],
		};
		const upload = await firstUpload(padded, Date.parse('2026-11-01T12:34:30.000Z'));
		expect(upload.gzip).toBe(true);
		expect(JSON.parse(decodedBody(upload.body, true)).batch_id).toBe(source.batch_id);
	});
});

describe('sendFunctionMetricsBatch', () => {
	test('retries 429 using Retry-After and treats 401 as a halt', async () => {
		const upload = await firstUpload(fixtureBatch(), Date.parse('2026-11-01T12:34:30.000Z'));
		const retry = await sendFunctionMetricsBatch({
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			upload,
			fetch: async () => new Response(null, { status: 429, headers: { 'retry-after': '2' } }),
			signal: new AbortController().signal,
			attempt: 0,
			nowMs: () => Date.parse('2026-11-01T12:34:30.000Z'),
		});
		expect(retry).toEqual({ outcome: 'retry', waitMs: 2000 });

		const halt = await sendFunctionMetricsBatch({
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			upload,
			fetch: async () => new Response(null, { status: 401 }),
			signal: new AbortController().signal,
			attempt: 0,
			nowMs: () => Date.parse('2026-11-01T12:34:30.000Z'),
		});
		expect(halt).toEqual({ outcome: 'terminal', status: 401, halt: true });
	});
});

describe('createFunctionMetricsExporter', () => {
	const observe = (
		collector: ReturnType<typeof createFunctionMetricsCollector>,
		runtimeId: string,
	) => {
		const call = collector.beginCall({
			declaration: functionMetricsTraceDeclaration({
				runtimeId,
			}),
			executionKey: 'job:billing',
		});
		collector.completeCall(call, false);
	};

	const collectorFor = (nowMs: () => number, limits?: { maxMinuteRows: number }) =>
		createFunctionMetricsCollector({
			environment: 'local',

			release: 'abcdef1',
			producerId: PRODUCER_ID,
			clock: {
				monotonicNs: () => BigInt(nowMs()) * 1_000_000n,
				wallTimeMs: nowMs,
			},
			batchId: () => '00000000-0000-4000-8000-000000000002',
			limits,
		});

	test('retries the same bytes after 5xx and counts a structural 4xx as dropped', async () => {
		const now = START_MS + 1_000;
		const bodies: Array<string | Uint8Array> = [];
		const statuses = [503, 204];
		const fetchFn: TransportFetch = async (_url, init) => {
			const body = init?.body;
			if (typeof body === 'string' || body instanceof Uint8Array) bodies.push(body);
			return new Response(null, { status: statuses.shift() ?? 204 });
		};
		const collector = collectorFor(() => now);
		observe(collector, 'rf_one');
		const exporter = createFunctionMetricsExporter({
			collector,
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			fetch: fetchFn,
			nowMs: () => now,
			random: () => 0,
			scheduleMs: 60_000,
		});
		await exporter.flush(1_000);
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toEqual(bodies[1]);
		expect(exporter.getStats().sent).toBe(1);
		await exporter.close();
	});

	test('halts on 404 without throwing and ignores later flushes', async () => {
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(String(args[0]));
		};
		try {
			const now = START_MS + 1_000;
			let posts = 0;
			const collector = collectorFor(() => now);
			observe(collector, 'rf_two');
			const exporter = createFunctionMetricsExporter({
				collector,
				url: 'http://rasputin.test/ingest/functionMetrics',
				ingestToken: 'rdn_test',
				fetch: async () => {
					posts += 1;
					return new Response(null, { status: 404 });
				},
				nowMs: () => now,
				random: () => 0,
				scheduleMs: 60_000,
			});
			await exporter.flush(500);
			observe(collector, 'rf_two');
			await exporter.flush(500);
			expect(posts).toBe(1);
			expect(warnings.some((line) => line.includes('ingest route is unavailable'))).toBe(true);
			expect(exporter.getStats()).toMatchObject({ halted: true, sent: 0 });
			await exporter.close();
		} finally {
			console.warn = original;
		}
	});

	test('drops expired items without posting them', async () => {
		let now = START_MS + 1_000;
		let posts = 0;
		const collector = collectorFor(() => now);
		observe(collector, 'rf_late');
		now = START_MS + 20 * 60_000;
		const exporter = createFunctionMetricsExporter({
			collector,
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			fetch: async () => {
				posts += 1;
				return new Response(null, { status: 204 });
			},
			nowMs: () => now,
			random: () => 0,
			scheduleMs: 60_000,
		});
		await exporter.flush(500);
		expect(posts).toBe(0);
		expect(exporter.getStats().dropped).toBeGreaterThan(0);
		await exporter.close();
	});

	test('drops queue overflow without merging into a sent batch', async () => {
		const now = START_MS + 1_000;
		let posts = 0;
		const collector = collectorFor(() => now, { maxMinuteRows: 1 });
		for (let index = 0; index < 40; index += 1) {
			observe(collector, `rf_${index}`);
		}
		const exporter = createFunctionMetricsExporter({
			collector,
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			fetch: async () => {
				posts += 1;
				return new Response(null, { status: 204 });
			},
			nowMs: () => now,
			random: () => 0,
			scheduleMs: 60_000,
		});
		await exporter.flush(5_000);
		expect(posts).toBe(32);
		expect(exporter.getStats().dropped).toBeGreaterThan(0);
		await exporter.close();
		await exporter.close();
	});

	test('a flush deadline aborts Retry-After and still exports the same counters later', async () => {
		const now = START_MS + 1_000;
		const bodies: Array<string | Uint8Array> = [];
		const statuses = [429, 204];
		const collector = collectorFor(() => now);
		observe(collector, 'rf_retry');
		const exporter = createFunctionMetricsExporter({
			collector,
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			fetch: async (_url, init) => {
				const status = statuses.shift() ?? 204;
				if (status === 204) {
					const body = init?.body;
					if (typeof body === 'string' || body instanceof Uint8Array) bodies.push(body);
				}
				return new Response(null, {
					status,
					headers: status === 429 ? { 'retry-after': '30' } : undefined,
				});
			},
			nowMs: () => now,
			random: () => 0,
			scheduleMs: 60_000,
		});

		const started = Date.now();
		await exporter.flush(200);
		expect(Date.now() - started).toBeLessThan(1_500);
		expect(exporter.getStats().sent).toBe(0);

		await exporter.flush(1_000);
		expect(exporter.getStats().sent).toBe(1);
		expect(bodies[0]).toBeDefined();
		const parsed: unknown = JSON.parse(decodedBody(bodies[0] ?? '', false));
		const validated = validateFunctionMetricsBatch(parsed, {
			observedAt: new Date(now),
			decodedByteLength: 2048,
		});
		expect(validated.ok).toBe(true);
		if (validated.ok) {
			expect(validated.batch.minutes[0]).toMatchObject({
				started_calls: 1,
				completed_calls: 1,
			});
		}
		await exporter.close();
	});

	test('concurrent flushes during an in-flight request keep both calls', async () => {
		const now = START_MS + 1_000;
		const accepted: FunctionMetricsBatch[] = [];
		let blocking: ((response: Response) => void) | undefined;
		let inFlight = 0;
		let maxInFlight = 0;
		let nextId = 2;
		const collector = createFunctionMetricsCollector({
			environment: 'local',

			release: 'abcdef1',
			producerId: PRODUCER_ID,
			clock: {
				monotonicNs: () => BigInt(now) * 1_000_000n,
				wallTimeMs: () => now,
			},
			batchId: () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`,
		});
		const fetchFn: TransportFetch = async (_url, init) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			try {
				if (!blocking) {
					const response = await new Promise<Response>((resolve) => {
						blocking = resolve;
					});
					return response;
				}
				const body = init?.body;
				if (typeof body === 'string' || body instanceof Uint8Array) {
					const parsed: unknown = JSON.parse(decodedBody(body, false));
					const validated = validateFunctionMetricsBatch(parsed, {
						observedAt: new Date(now),
						decodedByteLength: 2048,
					});
					if (validated.ok) accepted.push(validated.batch);
				}
				return new Response(null, { status: 204 });
			} finally {
				inFlight -= 1;
			}
		};
		observe(collector, 'rf_a');
		const exporter = createFunctionMetricsExporter({
			collector,
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			fetch: fetchFn,
			nowMs: () => now,
			random: () => 0,
			scheduleMs: 60_000,
		});

		const firstFlush = exporter.flush(5_000);
		const waitUntil = async (ready: () => boolean) => {
			const deadline = Date.now() + 2_000;
			while (!ready()) {
				if (Date.now() >= deadline) throw new Error('timed out waiting for in-flight export');
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 1);
				});
			}
		};
		await waitUntil(() => blocking !== undefined);
		const release = blocking;
		if (!release) throw new Error('missing in-flight export');

		observe(collector, 'rf_b');
		const waiting = Promise.all([exporter.flush(5_000), exporter.flush(5_000)]);
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});
		release(new Response(null, { status: 500 }));
		await Promise.all([firstFlush, waiting]);

		const startedFor = (runtimeId: string): number => {
			let started = 0;
			for (const batch of accepted) {
				const functionIndex = batch.functions.findIndex(
					(declaration) => declaration.runtime_id === runtimeId,
				);
				if (functionIndex < 0) continue;
				for (const minute of batch.minutes) {
					if (minute.function_index === functionIndex) started += minute.started_calls;
				}
			}
			return started;
		};

		expect(maxInFlight).toBe(1);
		expect(startedFor('rf_a')).toBe(1);
		expect(startedFor('rf_b')).toBe(1);
		expect(exporter.getStats()).toMatchObject({ sent: 2, dropped: 0 });
		await exporter.close();
	});

	test('a flush deadline aborts a hanging export', async () => {
		const now = START_MS + 1_000;
		const collector = collectorFor(() => now);
		observe(collector, 'rf_hang_flush');
		const exporter = createFunctionMetricsExporter({
			collector,
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			fetch: async () => await new Promise<Response>(() => {}),
			nowMs: () => now,
			random: () => 0,
			scheduleMs: 60_000,
		});

		const started = Date.now();
		await exporter.flush(200);
		expect(Date.now() - started).toBeLessThan(1_500);
		await exporter.close();
	});

	test('close aborts a hanging export within the shutdown budget and seals the collector', async () => {
		const now = START_MS + 1_000;
		const collector = collectorFor(() => now);
		observe(collector, 'rf_hang');
		const exporter = createFunctionMetricsExporter({
			collector,
			url: 'http://rasputin.test/ingest/functionMetrics',
			ingestToken: 'rdn_test',
			fetch: async () => await new Promise<Response>(() => {}),
			nowMs: () => now,
			random: () => 0,
			scheduleMs: 60_000,
		});

		const started = Date.now();
		await exporter.close();
		expect(Date.now() - started).toBeLessThan(3_500);
		expect(
			collector.beginCall({
				declaration: functionMetricsTraceDeclaration({
					runtimeId: 'rf_hang',
				}),
				executionKey: 'job:billing',
			}),
		).toBeUndefined();
		await exporter.close();
	});
});
