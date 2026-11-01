import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildNodeProbe } from '../../../../scripts/build-node-probe';
import type { IngestEvent } from '../../src/create-ingest-event/create-ingest-event-types';
import type { IngestSummary } from '../../src/suppression/suppression-types';
import { createTransport } from '../../src/transport/create-transport';
import { createQueue } from '../../src/transport/transport-queue';
import type { TransportFetch } from '../../src/transport/transport-types';

/** Real API ingest path — same route as apps/api post-ingest.handler. */
const INGEST_URL = 'http://localhost:3000/ingest';

// Bun's Process.off override only lists "memoryPressure".
const removeProcessListener = process.off.bind(process) as unknown as (
	event: string | symbol,
	listener: (...args: never[]) => void,
) => void;

const sampleEvent = (message = 'boom'): IngestEvent => ({
	type: 'Error',
	message,
	stack_frames: [{ filename: 'src/app.ts', lineno: 1, colno: 1, in_app: true }],
	occurred_at: '2026-07-29T12:00:00.000Z',
	environment: 'local',
	origin: 'server',
	resolution: 'none',
	release: 'abc',
});

const sampleSummary = (count = 10): IngestSummary => ({
	count,
	window_start: '2026-07-29T12:00:00.000Z',
	window_end: '2026-07-29T12:01:00.000Z',
	type: 'Error',
	message: 'boom',
	stack_frames: [{ filename: 'src/app.ts', lineno: 1, colno: 1, in_app: true, function: 'main' }],
	environment: 'local',
	origin: 'server',
	resolution: 'none',
	release: 'abc',
});

type CapturedRequest = {
	url: string;
	authorization: string | null;
	encoding: string | null;
	events: IngestEvent[];
	summaries: IngestSummary[];
	sdk_version?: string;
	sdk_name?: string;
	scrub_pii?: boolean;
	redact_keys?: string[];
	idempotency_key?: string;
};

const decodeBody = async (init?: RequestInit) => {
	const encoding = new Headers(init?.headers).get('content-encoding');
	const raw = init?.body;
	if (raw == null)
		return {
			encoding,
			events: [] as IngestEvent[],
			summaries: [] as IngestSummary[],
			sdk_version: undefined as string | undefined,
			sdk_name: undefined as string | undefined,
			scrub_pii: undefined as boolean | undefined,
			redact_keys: undefined as string[] | undefined,
			idempotency_key: undefined as string | undefined,
		};

	let text: string;
	if (typeof raw === 'string') {
		text = raw;
	} else if (raw instanceof Uint8Array) {
		text =
			encoding === 'gzip' ? gunzipSync(raw).toString('utf8') : Buffer.from(raw).toString('utf8');
	} else {
		text = String(raw);
	}

	const parsed = JSON.parse(text) as {
		events: IngestEvent[];
		summaries?: IngestSummary[];
		sdk_version?: string;
		sdk_name?: string;
		scrub_pii?: boolean;
		redact_keys?: string[];
		idempotency_key?: string;
	};
	return {
		encoding,
		events: parsed.events,
		summaries: parsed.summaries ?? [],
		sdk_version: parsed.sdk_version,
		sdk_name: parsed.sdk_name,
		scrub_pii: parsed.scrub_pii,
		redact_keys: parsed.redact_keys,
		idempotency_key: parsed.idempotency_key,
	};
};

/** `process.exit` is typed `never` — wrap so test code after a held exit stays reachable. */
const requestProcessExit = (code?: number | string | null) => {
	const exit: (code?: number | string | null) => void = process.exit;
	exit(code);
};

const hangingFetch: TransportFetch = async (_input, init) => {
	const signal = init?.signal;
	if (!signal) throw new Error('missing abort signal');

	await new Promise<void>((_resolve, reject) => {
		const tick = () => {
			if (signal.aborted) {
				reject(new DOMException('aborted', 'AbortError'));
				return;
			}
			setTimeout(tick, 5);
		};
		tick();
	});

	// Always return a Response to satisfy TransportFetch's return type
	return new Response('', { status: 204 });
};

const recordingFetch = (
	handler: (request: CapturedRequest) => Response | Promise<Response> = () =>
		Response.json({ ok: true }),
): { fetch: TransportFetch; received: CapturedRequest[] } => {
	const received: CapturedRequest[] = [];
	const fetch: TransportFetch = async (input, init) => {
		const url = String(input);
		const {
			encoding,
			events,
			summaries,
			sdk_version,
			sdk_name,
			scrub_pii,
			redact_keys,
			idempotency_key,
		} = await decodeBody(init);
		const captured: CapturedRequest = {
			url,
			authorization: new Headers(init?.headers).get('authorization'),
			encoding,
			events,
			summaries,
			sdk_version,
			sdk_name,
			scrub_pii,
			redact_keys,
			idempotency_key,
		};
		received.push(captured);
		return handler(captured);
	};
	return { fetch, received };
};

describe('transport queue priority', () => {
	test('drops repeats before summaries before first-sighting', () => {
		const queue = createQueue(2);
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('first-a'),
			priority: 'first',
			rawFrames: [],
		});
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('repeat'),
			priority: 'repeat',
			rawFrames: [],
		});
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('first-b'),
			priority: 'first',
			rawFrames: [],
		});

		expect(queue.size()).toBe(2);
		expect(queue.getStats()).toEqual({
			queued: 2,
			enqueued: 3,
			droppedIncoming: 0,
			droppedQueued: 1,
			droppedTotal: 1,
		});
		const drained = queue.drain(2);
		expect(drained.map((item) => (item.kind === 'event' ? item.event.message : 'summary'))).toEqual(
			['first-a', 'first-b'],
		);
	});

	test('protects summaries over repeats when the queue is full', () => {
		const queue = createQueue(2);
		queue.enqueue({
			kind: 'summary',
			summary: sampleSummary(),
			priority: 'summary',
			rawFrames: [],
		});
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('repeat'),
			priority: 'repeat',
			rawFrames: [],
		});
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('first'),
			priority: 'first',
			rawFrames: [],
		});

		expect(queue.size()).toBe(2);
		const kinds = queue.drain(2).map((item) => item.kind);
		expect(kinds).toContain('summary');
		expect(kinds).toContain('event');
	});

	test('drops incoming when it is lower priority than everything queued', () => {
		const queue = createQueue(1);
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('first'),
			priority: 'first',
			rawFrames: [],
		});
		queue.enqueue({
			kind: 'summary',
			summary: sampleSummary(),
			priority: 'summary',
			rawFrames: [],
		});
		const item = queue.drain(1)[0];
		expect(item?.kind).toBe('event');
		if (item?.kind === 'event') expect(item.event.message).toBe('first');
		expect(queue.getStats()).toMatchObject({
			droppedIncoming: 1,
			droppedQueued: 0,
			droppedTotal: 1,
		});
	});

	test('drain keeps at least one item and stops before exceeding a byte budget', () => {
		const queue = createQueue(10);
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('a'),
			priority: 'first',
			rawFrames: [],
			encodedBytes: 800,
		});
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('b'),
			priority: 'first',
			rawFrames: [],
			encodedBytes: 800,
		});
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('c'),
			priority: 'first',
			rawFrames: [],
			encodedBytes: 800,
		});
		const drained = queue.drain(10, 1000);
		expect(drained.map((item) => (item.kind === 'event' ? item.event.message : ''))).toEqual(['a']);
		expect(queue.size()).toBe(2);
	});
});

describe('createTransport', () => {
	const transports: ReturnType<typeof createTransport>[] = [];

	afterEach(async () => {
		while (transports.length) {
			await transports.pop()?.close();
		}
	});

	const transport = (overrides: Partial<Parameters<typeof createTransport>[0]> = {}) => {
		const created = createTransport({
			ingestUrl: INGEST_URL,
			projectApiKey: 'test-key',
			installSignalHandlers: false,
			flushIntervalMs: 60_000,
			maxRetries: 3,
			...overrides,
		});
		transports.push(created);
		return created;
	};

	test('POSTs { events } to the real /ingest URL with bearer auth', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ batchSize: 2, fetch });
		client.enqueue(sampleEvent('a'));
		client.enqueue(sampleEvent('b'));
		await client.flush(5_000);

		expect(received).toHaveLength(1);
		expect(received[0]?.url).toBe(INGEST_URL);
		expect(received[0]).toMatchObject({
			authorization: 'Bearer test-key',
			events: [{ message: 'a' }, { message: 'b' }],
			summaries: [],
		});
		expect(client.size()).toBe(0);
		expect(client.getStats()).toMatchObject({
			flushesStarted: 1,
			sendAttempts: 1,
			sendRetries: 0,
			batchesSucceeded: 1,
			batchesFailed: 0,
		});
	});

	test('POSTs sdk metadata on each batch', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({
			batchSize: 1,
			fetch,
			sdkVersion: '0.1.0',
			sdkName: '@rasputin-ai/core',
		});
		client.enqueue(sampleEvent('versioned'));
		await client.flush(5_000);

		expect(received[0]).toMatchObject({
			sdk_version: '0.1.0',
			sdk_name: '@rasputin-ai/core',
			scrub_pii: false,
		});
	});

	test('POSTs scrub_pii true when opted in', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({
			batchSize: 1,
			fetch,
			scrubPii: true,
		});
		client.enqueue(sampleEvent('scrub-pii'));
		await client.flush(5_000);

		expect(received[0]).toMatchObject({ scrub_pii: true });
	});

	test('POSTs redact_keys on events, summaries, and retries', async () => {
		let attempts = 0;
		const { fetch, received } = recordingFetch(() => {
			attempts += 1;
			if (attempts === 1) return new Response('', { status: 500 });
			return Response.json({ ok: true });
		});
		const client = transport({
			batchSize: 10,
			fetch,
			redactKeys: ['customerEmail', 'ssn'],
		});
		client.enqueue(sampleEvent('with-keys'));
		client.enqueueSummary(sampleSummary(2));
		await client.flush(5_000);

		expect(received.length).toBeGreaterThanOrEqual(1);
		for (const request of received) {
			expect(request.redact_keys).toEqual(['customerEmail', 'ssn']);
		}
	});

	test('POSTs summaries alongside events', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ batchSize: 10, fetch });
		client.enqueue(sampleEvent('exemplar'));
		client.enqueueSummary(sampleSummary(47000));
		await client.flush(5_000);

		expect(received[0]).toMatchObject({
			events: [{ message: 'exemplar' }],
			summaries: [{ type: 'Error', count: 47000 }],
		});
	});

	test('does not gzip payloads below the 32 KiB shipping threshold', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ batchSize: 1, fetch });
		client.enqueue(sampleEvent('x'.repeat(12_000)));
		await client.flush(5_000);

		expect(received[0]?.encoding).toBeNull();
		expect(received[0]?.events[0]?.message).toHaveLength(12_000);
	});

	test('gzips payloads at the 32 KiB shipping threshold', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ batchSize: 1, fetch });
		client.enqueue(sampleEvent('x'.repeat(40_000)));
		await client.flush(5_000);

		expect(received[0]?.encoding).toBe('gzip');
		expect(received[0]?.events[0]?.message).toHaveLength(40_000);
	});

	test('gzips payloads above threshold', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ gzipThresholdBytes: 100, batchSize: 1, fetch });
		client.enqueue(sampleEvent('x'.repeat(500)));
		await client.flush(5_000);

		expect(received[0]?.encoding).toBe('gzip');
		expect(received[0]?.events[0]?.message).toHaveLength(500);
	});

	test('retries 429 with Retry-After then succeeds', async () => {
		let attempts = 0;
		const { fetch, received } = recordingFetch(async () => {
			attempts += 1;
			if (attempts === 1) {
				return new Response('limited', {
					status: 429,
					headers: { 'Retry-After': '0' },
				});
			}
			return Response.json({ ok: true });
		});

		const client = transport({ batchSize: 1, maxRetries: 4, fetch });
		client.enqueue(sampleEvent('retry-me'));
		await client.flush(5_000);

		expect(attempts).toBeGreaterThan(1);
		expect(client.getStats()).toMatchObject({
			sendAttempts: 2,
			sendRetries: 1,
			rateLimitedResponses: 1,
			batchesSucceeded: 1,
		});
		expect(received.at(-1)).toMatchObject({
			url: INGEST_URL,
			events: [{ message: 'retry-me' }],
		});
	});

	test('drops permanently on 400', async () => {
		const { fetch, received } = recordingFetch(async () => new Response('nope', { status: 400 }));
		const client = transport({ batchSize: 1, maxRetries: 2, fetch });
		client.enqueue(sampleEvent('bad'));
		await client.flush(5_000);
		expect(client.size()).toBe(0);
		expect(received).toHaveLength(1);
		expect(client.getStats()).toMatchObject({
			batchesDropped: 1,
			lastFailureKind: 'non_retryable_http',
			lastFailureStatusCode: 400,
		});
	});

	test('disabled transport is a no-op', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ enabled: false, fetch });
		client.enqueue(sampleEvent('nope'));
		await client.flush();
		expect(client.size()).toBe(0);
		expect(received).toHaveLength(0);
	});

	test('an empty flush does not prevent a later queued event from flushing', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ batchSize: 10, fetch });

		await client.flush(5_000);
		expect(client.getStats()).toMatchObject({
			flushesStarted: 1,
			flushesJoined: 0,
			sendAttempts: 0,
		});

		client.enqueue(sampleEvent('after-empty-flush'));
		await client.flush(5_000);

		expect(received).toHaveLength(1);
		expect(received[0]?.events[0]?.message).toBe('after-empty-flush');
		expect(client.size()).toBe(0);
		expect(client.getStats()).toMatchObject({
			flushesStarted: 2,
			flushesJoined: 0,
			sendAttempts: 1,
			batchesSucceeded: 1,
		});
	});

	test('concurrent flushes share one active worker', async () => {
		let releaseFetch!: () => void;
		const fetchGate = new Promise<void>((resolve) => {
			releaseFetch = resolve;
		});
		const { fetch, received } = recordingFetch(async () => {
			await fetchGate;
			return Response.json({ ok: true });
		});
		const client = transport({ batchSize: 10, fetch });
		client.enqueue(sampleEvent('shared-flush'));

		const first = client.flush(5_000);
		const second = client.flush(5_000);
		expect(client.getStats()).toMatchObject({
			flushesStarted: 1,
			flushesJoined: 1,
		});

		releaseFetch();
		await Promise.all([first, second]);
		expect(received).toHaveLength(1);
		expect(client.size()).toBe(0);
	});

	test('close flushes queued events before marking the transport closed', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ batchSize: 10, fetch });
		client.enqueue(sampleEvent('on-close'));
		await client.close();
		expect(received).toHaveLength(1);
		expect(received[0]?.events[0]?.message).toBe('on-close');
	});

	test('500 response does not throw and re-queues for retry', async () => {
		const { fetch, received } = recordingFetch(async () => new Response('fail', { status: 500 }));
		const client = transport({ batchSize: 1, maxRetries: 0, fetch });
		client.enqueue(sampleEvent('server-error'));
		await expect(client.flush(1_000)).resolves.toBeUndefined();
		expect(received).toHaveLength(1);
		expect(client.size()).toBe(1);
		expect(client.getStats()).toMatchObject({
			batchesFailed: 1,
			serverErrorResponses: 1,
			lastFailureKind: 'server_error',
			lastFailureStatusCode: 500,
		});
	});

	test('malformed JSON response drops batch without throwing', async () => {
		const { fetch } = recordingFetch(async () => new Response('not-json', { status: 200 }));
		const client = transport({ batchSize: 1, maxRetries: 0, fetch });
		client.enqueue(sampleEvent('bad-json'));
		await expect(client.flush(1_000)).resolves.toBeUndefined();
		expect(client.size()).toBe(0);
	});

	test('flush timeout stops retry backoff instead of sleeping past abort', async () => {
		const fetch: TransportFetch = async () => {
			throw new Error('ECONNREFUSED');
		};
		const client = transport({ batchSize: 10, maxRetries: 5, fetch });
		client.enqueue(sampleEvent('refused'));

		const start = performance.now();
		await client.flush(300);
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(1_000);
		expect(client.size()).toBe(1);
		expect(client.getStats()).toMatchObject({
			batchesFailed: 1,
			flushTimeouts: 1,
			lastFailureKind: 'aborted',
		});
	}, 10_000);

	test('flush aborts a hanging ingest within the timeout and re-queues', async () => {
		const client = transport({ batchSize: 10, maxRetries: 0, fetch: hangingFetch });
		client.enqueue(sampleEvent('stuck'));

		const start = performance.now();
		await client.flush(500);
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(2_000);
		expect(client.size()).toBe(1);
		expect(client.getStats()).toMatchObject({
			batchesFailed: 1,
			flushTimeouts: 1,
			lastFailureKind: 'aborted',
		});
	}, 10_000);

	test('deploy shutdown flush bounds wait on hang and re-queues', async () => {
		const client = transport({ batchSize: 10, maxRetries: 0, fetch: hangingFetch });
		client.enqueue(sampleEvent('sigterm'));

		const start = performance.now();
		await client.flush(2_000);
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(3_500);
		expect(client.size()).toBe(1);
	}, 10_000);

	test('POSTs an idempotency_key on each batch', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ batchSize: 1, fetch });
		client.enqueue(sampleEvent('keyed'));
		await client.flush(5_000);

		expect(received[0]?.idempotency_key).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
		);
	});

	test('replay after timeout sends the same idempotency_key', async () => {
		const keys: (string | undefined)[] = [];
		let attempts = 0;
		const fetch: TransportFetch = async (input, init) => {
			attempts += 1;
			const { idempotency_key } = await decodeBody(init);
			keys.push(idempotency_key);
			if (attempts === 1) return hangingFetch(input, init);
			return Response.json({ ok: true });
		};

		const client = transport({ batchSize: 10, maxRetries: 0, fetch });
		client.enqueue(sampleEvent('once'));
		await client.flush(400);
		expect(client.size()).toBe(1);

		await client.flush(5_000);
		expect(client.size()).toBe(0);
		expect(keys).toHaveLength(2);
		expect(keys[0]).toBeDefined();
		expect(keys[1]).toBe(keys[0]);
		expect(client.getStats()).toMatchObject({
			batchReplays: 1,
			batchesFailed: 1,
			batchesSucceeded: 1,
			flushTimeouts: 1,
		});
	}, 10_000);

	test('prepareSummary remaps queued rawFrames at send', async () => {
		const { fetch, received } = recordingFetch();
		const raw = { file: '/app/dist/index.js', line: 10, column: 1, function: 'a' };
		const mapped = {
			filename: 'src/checkout.ts',
			function: 'processOrder',
			in_app: true,
		};
		const client = transport({
			batchSize: 10,
			fetch,
			prepareSummary: async (frames) => {
				expect(frames).toEqual([raw]);
				return { stack_frames: [mapped], resolution: 'exact' };
			},
		});

		client.enqueueSummary(sampleSummary(12), [raw]);
		await client.flush(5_000);

		expect(received[0]?.summaries[0]).toMatchObject({
			count: 12,
			stack_frames: [mapped],
			resolution: 'exact',
		});
	});

	test('SIGTERM exits after flush even when the host never calls process.exit', async () => {
		const nativeExit = process.exit.bind(process);
		const exits: number[] = [];
		let flushed = false;

		const fetch: TransportFetch = async () => {
			await Bun.sleep(50);
			flushed = true;
			return Response.json({ ok: true });
		};

		process.exit = ((code?: number | string | null) => {
			exits.push(typeof code === 'number' ? code : 0);
			return undefined as never;
		}) as typeof process.exit;

		const client = createTransport({
			ingestUrl: INGEST_URL,
			projectApiKey: 'test-key',
			installSignalHandlers: true,
			flushIntervalMs: 60_000,
			maxRetries: 0,
			fetch,
		});
		transports.push(client);
		client.enqueue(sampleEvent('signal-exit'));

		try {
			process.emit('SIGTERM');
			const deadline = Date.now() + 2_000;
			while (exits.length === 0 && Date.now() < deadline) {
				await Bun.sleep(20);
			}
			expect(flushed).toBe(true);
			expect(exits).toEqual([143]);
		} finally {
			process.exit = nativeExit;
		}
	}, 10_000);

	test('close drops leftover events after the shutdown budget and reports once', async () => {
		const lines: string[] = [];
		const original = console.error;
		console.error = (message?: unknown) => {
			if (typeof message === 'string') lines.push(message);
		};
		const client = transport({ batchSize: 10, maxRetries: 5, fetch: hangingFetch });
		client.enqueue(sampleEvent('shutdown-drop'));
		const start = performance.now();
		try {
			await client.close();
			expect(performance.now() - start).toBeLessThan(4_000);
			expect(client.size()).toBe(0);
			expect(lines.some((line) => line.includes('Dropped') && line.includes('telemetry'))).toBe(
				true,
			);
		} finally {
			console.error = original;
		}
	}, 10_000);

	test('a shorter joined flush aborts the in-flight send', async () => {
		const client = transport({ batchSize: 10, maxRetries: 0, fetch: hangingFetch });
		client.enqueue(sampleEvent('join-timeout'));
		const first = client.flush(5_000);
		const second = client.flush(200);
		const start = performance.now();
		await Promise.all([first, second]);
		expect(performance.now() - start).toBeLessThan(2_000);
		expect(client.getStats().flushTimeouts).toBeGreaterThan(0);
	}, 10_000);

	test('awaited flush keeps a background deadline from going unref', async () => {
		const client = transport({
			batchSize: 10,
			maxRetries: 0,
			requestTimeoutMs: 2_000,
			flushIntervalMs: 10,
			fetch: () => new Promise(() => {}),
		});
		client.enqueue(sampleEvent('join-hold'));
		await Bun.sleep(40);
		const start = performance.now();
		await client.flush(10_000);
		expect(performance.now() - start).toBeLessThan(4_000);
		expect(client.getStats().flushTimeouts).toBeGreaterThan(0);
	}, 10_000);

	test('drops a failed batch after too many flush replays', async () => {
		const { fetch } = recordingFetch(async () => new Response('fail', { status: 500 }));
		const client = transport({ batchSize: 1, maxRetries: 0, fetch });
		client.enqueue(sampleEvent('expire'));
		for (let attempt = 0; attempt < 9; attempt++) {
			await client.flush(200);
		}
		expect(client.size()).toBe(0);
		expect(client.getStats().batchesDropped).toBeGreaterThan(0);
	}, 10_000);

	test('beforeFlush runs on the periodic timer', async () => {
		let flushed = 0;
		const { fetch, received } = recordingFetch();
		const client = transport({
			batchSize: 10,
			flushIntervalMs: 30,
			fetch,
			beforeFlush: () => {
				flushed += 1;
			},
		});
		client.enqueue(sampleEvent('timer'));
		const deadline = Date.now() + 1_000;
		while (received.length === 0 && Date.now() < deadline) {
			await Bun.sleep(20);
		}
		expect(received.length).toBeGreaterThan(0);
		expect(flushed).toBeGreaterThan(0);
	}, 10_000);

	test('byte cap drops queued events before they accumulate unbounded payloads', () => {
		const queue = createQueue(500, 800);
		const huge = sampleEvent('x'.repeat(400));
		queue.enqueue({ kind: 'event', event: huge, priority: 'first', rawFrames: [] });
		queue.enqueue({ kind: 'event', event: huge, priority: 'first', rawFrames: [] });
		queue.enqueue({ kind: 'event', event: huge, priority: 'first', rawFrames: [] });
		expect(queue.size()).toBeLessThan(3);
		expect(queue.getStats().droppedTotal).toBeGreaterThan(0);
	});

	test('SIGTERM does not patch process.exit so later application code cannot run', async () => {
		const nativeExit = process.exit.bind(process);
		const exits: number[] = [];
		const stub: typeof process.exit = ((code?: number | string | null) => {
			exits.push(typeof code === 'number' ? code : 0);
		}) as typeof process.exit;
		process.exit = stub;

		const client = createTransport({
			ingestUrl: INGEST_URL,
			projectApiKey: 'test-key',
			installSignalHandlers: true,
			flushIntervalMs: 60_000,
			maxRetries: 0,
			fetch: async () => {
				await Bun.sleep(80);
				return Response.json({ ok: true });
			},
		});
		transports.push(client);
		client.enqueue(sampleEvent('during-bounce'));

		try {
			process.emit('SIGTERM');
			expect(process.exit).toBe(stub);
			requestProcessExit(0);
			expect(exits).toEqual([0]);
			const deadline = Date.now() + 2_000;
			while (!exits.includes(143) && Date.now() < deadline) {
				await Bun.sleep(20);
			}
			expect(exits).toEqual([0, 143]);
		} finally {
			process.exit = nativeExit;
		}
	}, 10_000);

	test('counts raw frame bytes against the queue cap', () => {
		const queue = createQueue(10, 1024);
		queue.enqueue({
			kind: 'event',
			event: sampleEvent('frame'),
			priority: 'first',
			rawFrames: [{ file: 'x'.repeat(2_000_000), line: 1, column: 1 }],
		});
		expect(queue.size()).toBe(0);
		expect(queue.getStats().droppedIncoming).toBe(1);
	});

	test('enqueue during beforeFlush joins the in-progress flush', async () => {
		let fetches = 0;
		let release: (value: Response) => void = () => {};
		const pending = new Promise<Response>((resolve) => {
			release = resolve;
		});
		let once = false;
		const client = createTransport({
			ingestUrl: INGEST_URL,
			projectApiKey: 'test-key',
			installSignalHandlers: false,
			batchSize: 1,
			maxRetries: 0,
			fetch: async () => {
				fetches += 1;
				return pending;
			},
			beforeFlush: () => {
				if (once) return;
				once = true;
				client.enqueue(sampleEvent('from-hook'));
			},
		});
		transports.push(client);
		client.enqueue(sampleEvent('seed'));
		const flushing = client.flush(1_000);
		await Bun.sleep(30);
		expect(fetches).toBe(1);
		release(Response.json({ ok: true }));
		await flushing;
		await client.close();
	});

	test('does not force-exit SIGTERM when the host has its own handler', async () => {
		const nativeExit = process.exit.bind(process);
		const exits: number[] = [];
		process.exit = ((code?: number | string | null) => {
			exits.push(typeof code === 'number' ? code : 0);
			return undefined as never;
		}) as typeof process.exit;
		const host = () => {};
		process.on('SIGTERM', host);
		const client = createTransport({
			ingestUrl: INGEST_URL,
			projectApiKey: 'test-key',
			installSignalHandlers: true,
			flushIntervalMs: 60_000,
			maxRetries: 0,
			fetch: async () => Response.json({ ok: true }),
		});
		transports.push(client);
		try {
			process.emit('SIGTERM');
			await Bun.sleep(40);
			expect(exits).toEqual([]);
		} finally {
			removeProcessListener('SIGTERM', host);
			process.exit = nativeExit;
		}
	}, 10_000);

	test('drops a batch after aborted preparation replays', async () => {
		let hang = false;
		const client = transport({
			batchSize: 10,
			maxRetries: 0,
			prepareEvent: async ({ event }) => {
				if (hang) await new Promise(() => {});
				return event;
			},
			fetch: async () => new Response('fail', { status: 500 }),
		});
		client.enqueue(sampleEvent('abort-replay'));
		await client.flush(50);
		hang = true;
		for (let index = 0; index < 10; index++) await client.flush(10);
		expect(client.getStats().batchesDropped).toBeGreaterThan(0);
		hang = false;
		await client.close();
	}, 10_000);

	test('flush returns when send ignores abort', async () => {
		const client = transport({
			batchSize: 10,
			maxRetries: 0,
			fetch: () => new Promise(() => {}),
		});
		client.enqueue(sampleEvent('ignore-abort'));
		const started = performance.now();
		await client.flush(40);
		expect(performance.now() - started).toBeLessThan(2_000);
		await client.close();
	}, 10_000);
});

describe('process.exit subprocess semantics', () => {
	const probeSource = resolve('packages/core/src/transport/process-exit-probe.ts');

	const runProbe = async (
		runtime: 'bun' | 'node',
	): Promise<{ code: number | null; stdout: string }> => {
		const command =
			runtime === 'bun'
				? [process.execPath, probeSource]
				: [
						'node',
						buildNodeProbe(probeSource, join(tmpdir(), `rasputin-exit-probe-${process.pid}.mjs`)),
					];
		const child = spawn(command[0] as string, command.slice(1), {
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {
				...process.env,
				RASPUTIN_EXIT_SCENARIO: 'exit-after-code',
				RASPUTIN_EXIT_INGEST_URL: 'http://127.0.0.1:1/ingest',
			},
		});
		let stdout = '';
		child.stdout.on('data', (chunk) => {
			stdout += String(chunk);
		});
		const code = await new Promise<number | null>((resolveExit) => {
			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				resolveExit(99);
			}, 8_000);
			child.on('exit', (exitCode) => {
				clearTimeout(timer);
				resolveExit(exitCode);
			});
		});
		return { code, stdout };
	};

	for (const runtime of ['bun', 'node'] as const) {
		test(`${runtime} process.exit after SIGTERM does not run later application code`, async () => {
			const result = await runProbe(runtime);
			expect(result.stdout).not.toContain('this should never execute');
			expect(result.code).toBe(0);
		}, 15_000);
	}
});
