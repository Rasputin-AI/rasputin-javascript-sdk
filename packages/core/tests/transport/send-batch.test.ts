import { describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import type { IngestEvent } from '../../src/create-ingest-event/create-ingest-event-types';
import { sendBatch } from '../../src/transport/send-batch';
import type { TransportFetch } from '../../src/transport/transport-types';

const INGEST_URL = 'http://localhost:3000/ingest';

const sampleEvent = (message = 'send-batch'): IngestEvent => ({
	type: 'Error',
	message,
	stack_frames: [{ filename: 'src/app.ts', lineno: 1, colno: 1, in_app: true }],
	occurred_at: '2026-07-29T12:00:00.000Z',
	environment: 'local',
	origin: 'server',
	resolution: 'none',
	release: 'abc',
});

describe('sendBatch JSON transport', () => {
	test('retries the same encoded JSON body and idempotency key', async () => {
		const bodies: string[] = [];
		const keys: (string | null)[] = [];
		let attempts = 0;
		const fetch: TransportFetch = async (_url, init) => {
			attempts += 1;
			keys.push(JSON.parse(String(init?.body)).idempotency_key);
			bodies.push(String(init?.body));
			if (attempts === 1) {
				return new Response('limited', { status: 429, headers: { 'Retry-After': '0' } });
			}
			return Response.json({ ok: true });
		};
		const result = await sendBatch({
			ingestUrl: INGEST_URL,
			projectApiKey: 'k',
			events: [sampleEvent()],
			idempotencyKey: 'same-key',
			gzipThresholdBytes: 1024 * 1024,
			maxRetries: 2,
			fetch,
			signal: new AbortController().signal,
		});
		expect(result.outcome).toBe('ok');
		expect(attempts).toBe(2);
		expect(bodies[0]).toBe(bodies[1]);
		expect(keys).toEqual(['same-key', 'same-key']);
		expect(JSON.parse(bodies[0]!).events[0].message).toBe('send-batch');
	});

	test('gzips JSON at 32 KiB with level 1 and retries the same compressed body', async () => {
		const bodies: Uint8Array[] = [];
		const encodings: (string | null)[] = [];
		let attempts = 0;
		const pad = 'x'.repeat(40_000);
		const fetch: TransportFetch = async (_url, init) => {
			attempts += 1;
			encodings.push(new Headers(init?.headers).get('content-encoding'));
			const raw = init?.body;
			bodies.push(raw instanceof Uint8Array ? raw : Buffer.from(String(raw)));
			if (attempts === 1) {
				return new Response('limited', { status: 429, headers: { 'Retry-After': '0' } });
			}
			return Response.json({ ok: true });
		};
		const result = await sendBatch({
			ingestUrl: INGEST_URL,
			projectApiKey: 'k',
			events: [sampleEvent(pad)],
			gzipThresholdBytes: 32_768,
			maxRetries: 2,
			fetch,
			signal: new AbortController().signal,
		});
		expect(result.outcome).toBe('ok');
		expect(attempts).toBe(2);
		expect(encodings).toEqual(['gzip', 'gzip']);
		expect(Buffer.from(bodies[0]!).equals(Buffer.from(bodies[1]!))).toBe(true);
		const json = gunzipSync(bodies[0]!).toString('utf8');
		expect(JSON.parse(json).events[0].message).toBe(pad);
		expect(bodies[0]![8]).toBe(4);
	});
});
