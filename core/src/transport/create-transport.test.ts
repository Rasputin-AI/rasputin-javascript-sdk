import { afterEach, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import type { IngestEvent } from '../create-ingest-event/create-ingest-event-types';
import type { IngestSummary } from '../suppression/suppression-types';
import { createTransport } from './create-transport';
import { createQueue } from './transport-queue';
import type { TransportFetch } from './transport-types';

/** Real API ingest path — same route as apps/api post-ingest.handler. */
const INGEST_URL = 'http://localhost:3000/ingest';

const sampleEvent = (message = 'boom'): IngestEvent => ({
	type: 'Error',
	message,
	stack_frames: [{ filename: 'src/app.ts', lineno: 1, colno: 1, in_app: true }],
	occurred_at: '2026-07-29T12:00:00.000Z',
	environment: 'test',
	origin: 'server',
	release: 'abc',
});

const sampleSummary = (count = 10): IngestSummary => ({
	count,
	window_start: '2026-07-29T12:00:00.000Z',
	window_end: '2026-07-29T12:01:00.000Z',
	type: 'Error',
	message: 'boom',
	stack_frames: [{ filename: 'src/app.ts', lineno: 1, colno: 1, in_app: true, function: 'main' }],
	environment: 'test',
	origin: 'server',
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
		idempotency_key?: string;
	};
	return {
		encoding,
		events: parsed.events,
		summaries: parsed.summaries ?? [],
		sdk_version: parsed.sdk_version,
		sdk_name: parsed.sdk_name,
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
		const { encoding, events, summaries, sdk_version, sdk_name, idempotency_key } =
			await decodeBody(init);
		const captured: CapturedRequest = {
			url,
			authorization: new Headers(init?.headers).get('authorization'),
			encoding,
			events,
			summaries,
			sdk_version,
			sdk_name,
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
		});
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
	});

	test('disabled transport is a no-op', async () => {
		const { fetch, received } = recordingFetch();
		const client = transport({ enabled: false, fetch });
		client.enqueue(sampleEvent('nope'));
		await client.flush();
		expect(client.size()).toBe(0);
		expect(received).toHaveLength(0);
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
	}, 10_000);

	test('flush aborts a hanging ingest within the timeout and re-queues', async () => {
		const client = transport({ batchSize: 10, maxRetries: 0, fetch: hangingFetch });
		client.enqueue(sampleEvent('stuck'));

		const start = performance.now();
		await client.flush(500);
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(2_000);
		expect(client.size()).toBe(1);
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

	test('SIGTERM holds process.exit until flush completes', async () => {
		const nativeExit = process.exit.bind(process);
		const exits: { flushed: boolean }[] = [];
		let flushed = false;

		const fetch: TransportFetch = async () => {
			await Bun.sleep(150);
			flushed = true;
			return Response.json({ ok: true });
		};

		const holdExit: typeof process.exit = ((code?: number | string | null) => {
			exits.push({ flushed });
			void code;
		}) as typeof process.exit;
		process.exit = holdExit;

		const client = createTransport({
			ingestUrl: INGEST_URL,
			projectApiKey: 'test-key',
			installSignalHandlers: true,
			flushIntervalMs: 60_000,
			maxRetries: 0,
			fetch,
		});
		transports.push(client);
		client.enqueue(sampleEvent('during-bounce'));

		try {
			process.emit('SIGTERM');
			requestProcessExit(0);
			expect(exits).toEqual([]);

			const deadline = Date.now() + 2_000;
			while (exits.length === 0 && Date.now() < deadline) {
				await Bun.sleep(20);
			}

			expect(flushed).toBe(true);
			expect(exits).toEqual([{ flushed: true }]);
		} finally {
			process.exit = nativeExit;
		}
	}, 10_000);
});
