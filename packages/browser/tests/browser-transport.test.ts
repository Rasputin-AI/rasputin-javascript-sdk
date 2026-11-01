import { describe, expect, test } from 'bun:test';
import { createBrowserTransport } from '../src/browser-transport.ts';
import type { BrowserIngestEvent } from '../src/ingest-types.ts';

const event = (message: string): BrowserIngestEvent => ({
	type: 'Error',
	message,
	stack_frames: [],
	occurred_at: new Date().toISOString(),
	environment: 'local',
	origin: 'client',
	resolution: 'none',
	release: 'deadbeef',
});

describe('browser transport', () => {
	test('never throws and drops when the queue is full', async () => {
		const transport = createBrowserTransport({
			ingestUrl: 'https://example.test/ingest',
			publicKey: 'rdn_test',
			sdkName: '@rasputin-ai/browser',
			sdkVersion: '0.0.0',
			enabled: true,
			maxQueueSize: 1,
			maxRetries: 0,
			fetch: async () => {
				throw new Error('offline');
			},
		});
		transport.enqueue(event('one'));
		transport.enqueue(event('two'));
		expect(transport.getStats().droppedTotal).toBeGreaterThan(0);
		await transport.flush();
		await transport.close();
	});

	test('unload flush sends the DSN bearer instead of headerless sendBeacon', async () => {
		const beacons: unknown[] = [];
		const sent: Array<{ authorization: string | null; keepalive?: boolean }> = [];
		const previousNavigator = Reflect.get(globalThis, 'navigator');
		Reflect.set(globalThis, 'navigator', {
			sendBeacon: (url: string, body: unknown) => {
				beacons.push({ url, body });
				return true;
			},
		});
		try {
			const transport = createBrowserTransport({
				ingestUrl: 'https://example.test/ingest',
				publicKey: 'rdn_test',
				sdkName: '@rasputin-ai/browser',
				sdkVersion: '0.0.0',
				enabled: true,
				fetch: async (_url, init) => {
					sent.push({
						authorization: new Headers(init?.headers).get('authorization'),
						keepalive: init?.keepalive === true,
					});
					return { status: 200, ok: true };
				},
			});
			transport.enqueue(event('boom'));
			await transport.close();
			expect(beacons).toEqual([]);
			expect(sent).toEqual([{ authorization: 'Bearer rdn_test', keepalive: true }]);
		} finally {
			if (previousNavigator === undefined) Reflect.deleteProperty(globalThis, 'navigator');
			else Reflect.set(globalThis, 'navigator', previousNavigator);
		}
	});

	test('retries reuse the same idempotency key for one delivery', async () => {
		const keys: string[] = [];
		let attempts = 0;
		const transport = createBrowserTransport({
			ingestUrl: 'https://example.test/ingest',
			publicKey: 'rdn_test',
			sdkName: '@rasputin-ai/browser',
			sdkVersion: '0.0.0',
			enabled: true,
			maxRetries: 2,
			flushIntervalMs: 60_000,
			fetch: async (_url, init) => {
				attempts += 1;
				const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
				if (typeof body.idempotency_key === 'string') keys.push(body.idempotency_key);
				if (attempts < 3) throw new Error('offline');
				return { status: 200, ok: true };
			},
		});
		transport.enqueue(event('one'));
		await transport.flush();
		expect(keys).toHaveLength(3);
		expect(new Set(keys).size).toBe(1);
		expect(transport.getStats().sendRetries).toBe(2);
		await transport.close();
	});

	test('a later flush of a failed batch keeps the original idempotency key', async () => {
		const keys: string[] = [];
		let attempts = 0;
		const transport = createBrowserTransport({
			ingestUrl: 'https://example.test/ingest',
			publicKey: 'rdn_test',
			sdkName: '@rasputin-ai/browser',
			sdkVersion: '0.0.0',
			enabled: true,
			maxRetries: 0,
			flushIntervalMs: 60_000,
			fetch: async (_url, init) => {
				attempts += 1;
				const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
				if (typeof body.idempotency_key === 'string') keys.push(body.idempotency_key);
				if (attempts === 1) throw new Error('offline');
				return { status: 200, ok: true };
			},
		});
		transport.enqueue(event('one'));
		await transport.flush();
		await transport.flush();
		expect(keys).toHaveLength(2);
		expect(keys[0]).toBe(keys[1]);
		await transport.close();
	});

	test('unload payloads over the keepalive bound are dropped and counted', async () => {
		const sent: string[] = [];
		const transport = createBrowserTransport({
			ingestUrl: 'https://example.test/ingest',
			publicKey: 'rdn_test',
			sdkName: '@rasputin-ai/browser',
			sdkVersion: '0.0.0',
			enabled: true,
			maxQueueBytes: 256 * 1024,
			fetch: async (_url, init) => {
				if (typeof init?.body === 'string') sent.push(init.body);
				return { status: 200, ok: true };
			},
		});
		transport.enqueue(event('x'.repeat(70_000)));
		await transport.close();
		expect(sent).toEqual([]);
		expect(transport.getStats().droppedKeepalive).toBeGreaterThan(0);
		expect(transport.getStats().droppedTotal).toBeGreaterThan(0);
		expect(transport.getStats().lastFailureKind).toBe('too_large');
	});

	test('failed keepalive delivery increments drop counters', async () => {
		const transport = createBrowserTransport({
			ingestUrl: 'https://example.test/ingest',
			publicKey: 'rdn_test',
			sdkName: '@rasputin-ai/browser',
			sdkVersion: '0.0.0',
			enabled: true,
			fetch: async () => {
				throw new Error('unload failed');
			},
		});
		transport.enqueue(event('boom'));
		await transport.close();
		expect(transport.getStats().droppedKeepalive).toBeGreaterThan(0);
		expect(transport.getStats().droppedTotal).toBeGreaterThan(0);
		expect(transport.getStats().batchesDropped).toBeGreaterThan(0);
	});

	test('unload delivers a later event after a previously failed keyed batch', async () => {
		const messages: string[] = [];
		let attempts = 0;
		const transport = createBrowserTransport({
			ingestUrl: 'https://example.test/ingest',
			publicKey: 'rdn_test',
			sdkName: '@rasputin-ai/browser',
			sdkVersion: '0.0.0',
			enabled: true,
			maxRetries: 0,
			flushIntervalMs: 60_000,
			fetch: async (_url, init) => {
				attempts += 1;
				if (attempts === 1) throw new Error('offline');
				const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
				const events = Array.isArray(body.events) ? body.events : [];
				for (const item of events) {
					if (!item || typeof item !== 'object' || !('message' in item)) continue;
					if (typeof item.message === 'string') messages.push(item.message);
				}
				return { status: 200, ok: true };
			},
		});
		transport.enqueue(event('retry-me'));
		await transport.flush();
		transport.enqueue(event('later'));
		await transport.close();
		expect(messages).toEqual(['retry-me', 'later']);
		expect(transport.getStats().droppedKeepalive).toBe(0);
	});

	test('failed unload of a keyed batch counts leftover later events', async () => {
		const transport = createBrowserTransport({
			ingestUrl: 'https://example.test/ingest',
			publicKey: 'rdn_test',
			sdkName: '@rasputin-ai/browser',
			sdkVersion: '0.0.0',
			enabled: true,
			maxRetries: 0,
			flushIntervalMs: 60_000,
			fetch: async () => {
				throw new Error('offline');
			},
		});
		transport.enqueue(event('retry-me'));
		await transport.flush();
		transport.enqueue(event('later'));
		await transport.close();
		expect(transport.getStats().droppedKeepalive).toBeGreaterThan(0);
		expect(transport.getStats().droppedTotal).toBeGreaterThan(0);
	});

	test('disabled transport is a no-op', async () => {
		let calls = 0;
		const transport = createBrowserTransport({
			ingestUrl: 'https://example.test/ingest',
			publicKey: 'rdn_test',
			sdkName: '@rasputin-ai/browser',
			sdkVersion: '0.0.0',
			enabled: false,
			fetch: async () => {
				calls += 1;
				return { status: 200, ok: true };
			},
		});
		transport.enqueue(event('nope'));
		await transport.flush();
		expect(calls).toBe(0);
		expect(transport.getStats().enqueued).toBe(0);
	});
});
