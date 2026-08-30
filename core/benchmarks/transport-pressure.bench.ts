import type { IngestEvent } from '../src/create-ingest-event/create-ingest-event-types';
import { createTransport } from '../src/transport/create-transport';

const smoke = Bun.argv.includes('--smoke');
const enqueueCount =
	Number(process.env.RASPUTIN_TRANSPORT_PRESSURE_EVENTS) || (smoke ? 10_000 : 1_000_000);
const maxQueueSize = Number(process.env.RASPUTIN_TRANSPORT_PRESSURE_QUEUE) || 500;
const sampleEvent: IngestEvent = {
	type: 'Error',
	message: 'transport pressure benchmark '.repeat(20),
	stack_frames: [{ filename: 'src/app.ts', lineno: 1, colno: 1, in_app: true }],
	occurred_at: '2026-08-25T00:00:00.000Z',
	environment: 'benchmark',
	origin: 'server',
	release: 'abcdef0',
};
const rounded = (value: number) => Number(value.toFixed(2));

const runOfflineSaturation = async () => {
	let fetchCalls = 0;
	const transport = createTransport({
		ingestUrl: 'http://127.0.0.1:1/ingest',
		projectApiKey: 'test-key',
		maxQueueSize,
		batchSize: maxQueueSize + 1,
		flushIntervalMs: 60_000,
		maxRetries: 0,
		installSignalHandlers: false,
		fetch: async () => {
			fetchCalls++;
			return new Response('offline', { status: 503 });
		},
	});
	const before = process.memoryUsage();
	const cpuStartedAt = process.cpuUsage();
	const startedAt = performance.now();
	for (let index = 0; index < enqueueCount; index++) transport.enqueue(sampleEvent, 'repeat');
	const enqueueMs = performance.now() - startedAt;
	const queuedBeforeFlush = transport.size();
	await transport.flush(5_000);
	const cpu = process.cpuUsage(cpuStartedAt);
	const after = process.memoryUsage();
	const queuedAfterFailure = transport.size();
	const queueStats = transport.getStats();
	await transport.close();
	return {
		scenario: 'offline-saturation',
		eventsAttempted: enqueueCount,
		queueLimit: maxQueueSize,
		queuedBeforeFlush,
		queuedAfterFailure,
		queueDrops: queueStats.droppedTotal,
		fetchCalls,
		enqueueRps: rounded(enqueueCount / (enqueueMs / 1_000)),
		cpuUsPerEnqueue: rounded((cpu.user + cpu.system) / enqueueCount),
		heapDeltaKb: rounded((after.heapUsed - before.heapUsed) / 1024),
		rssDeltaKb: rounded((after.rss - before.rss) / 1024),
	};
};

const runGzipBatching = async () => {
	let fetchCalls = 0;
	let gzipBatches = 0;
	let wireBytes = 0;
	const transport = createTransport({
		ingestUrl: 'http://127.0.0.1:1/ingest',
		projectApiKey: 'test-key',
		maxQueueSize: enqueueCount,
		batchSize: 30,
		gzipThresholdBytes: 1,
		flushIntervalMs: 60_000,
		maxRetries: 0,
		installSignalHandlers: false,
		fetch: async (_input, init) => {
			fetchCalls++;
			if (new Headers(init?.headers).get('content-encoding') === 'gzip') gzipBatches++;
			const body = init?.body;
			if (typeof body === 'string') wireBytes += Buffer.byteLength(body);
			else if (body instanceof Uint8Array) wireBytes += body.byteLength;
			return Response.json({ ok: true });
		},
	});
	const cpuStartedAt = process.cpuUsage();
	const startedAt = performance.now();
	for (let index = 0; index < enqueueCount; index++) transport.enqueue(sampleEvent, 'first');
	await transport.flush(60_000);
	const elapsedMs = performance.now() - startedAt;
	const cpu = process.cpuUsage(cpuStartedAt);
	const remaining = transport.size();
	await transport.close();
	return {
		scenario: 'gzip-batching',
		eventsAttempted: enqueueCount,
		remaining,
		fetchCalls,
		gzipBatches,
		avgWireBytesPerBatch: rounded(wireBytes / Math.max(1, fetchCalls)),
		drainedRps: rounded(enqueueCount / (elapsedMs / 1_000)),
		cpuUsPerEvent: rounded((cpu.user + cpu.system) / enqueueCount),
	};
};

const results = [await runOfflineSaturation(), await runGzipBatching()];
if (
	results[0]?.queuedBeforeFlush !== maxQueueSize ||
	results[0]?.queuedAfterFailure > maxQueueSize ||
	results[0]?.queueDrops !== enqueueCount - maxQueueSize
) {
	throw new Error('Offline transport queue bound or drop accounting failed.');
}
if (results[1]?.remaining !== 0 || results[1]?.gzipBatches !== results[1]?.fetchCalls) {
	throw new Error('Gzip batching did not completely drain as expected.');
}
console.table(results);
