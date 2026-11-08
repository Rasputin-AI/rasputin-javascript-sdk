import { describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { encodeJsonRequestBody } from '../../src/transport/encode-json-request-body';
import { defaultIngestFetch } from '../../src/transport/node-http-fetch';

describe('defaultIngestFetch', () => {
	test('POSTs gzip Uint8Array bodies that a server can inflate', async () => {
		const received: Array<{ encoding: string | null; body: unknown }> = [];
		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			async fetch(request) {
				const raw = Buffer.from(await request.arrayBuffer());
				const gzipped = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
				received.push({
					encoding: request.headers.get('content-encoding'),
					body: JSON.parse(gzipped ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')),
				});
				return Response.json({ ok: true });
			},
		});
		try {
			const encoded = encodeJsonRequestBody({ pad: 'x'.repeat(40_000) });
			expect(encoded.gzip).toBe(true);
			const response = await defaultIngestFetch()(`http://127.0.0.1:${server.port}/manifest`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Content-Encoding': 'gzip',
				},
				body: encoded.body,
			});
			expect(response.ok).toBe(true);
			expect(received).toEqual([
				{
					encoding: 'gzip',
					body: { pad: 'x'.repeat(40_000) },
				},
			]);
		} finally {
			server.stop();
		}
	});

	test('an already-aborted signal rejects without opening a socket', async () => {
		const controller = new AbortController();
		controller.abort();
		const started = Date.now();
		await expect(
			defaultIngestFetch()('http://10.255.255.1:81/', {
				method: 'POST',
				body: '{}',
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	test('abort rejects a connecting request without waiting for TCP timeout', async () => {
		const controller = new AbortController();
		const pending = defaultIngestFetch()('http://10.255.255.1:81/', {
			method: 'POST',
			body: '{}',
			signal: controller.signal,
		});
		await Bun.sleep(20);
		const started = Date.now();
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	test('unreachable host aborts at connect timeout', async () => {
		const started = Date.now();
		await expect(
			defaultIngestFetch()('http://10.255.255.1:81/', { method: 'POST', body: '{}' }),
		).rejects.toMatchObject({ name: 'ConnectTimeoutError' });
		expect(Date.now() - started).toBeLessThan(4_000);
	});

	test('a finished request removes its abort listener', async () => {
		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch() {
				return Response.json({ ok: true });
			},
		});
		const controller = new AbortController();
		const signal = controller.signal;
		let live = 0;
		const add = AbortSignal.prototype.addEventListener;
		const remove = AbortSignal.prototype.removeEventListener;
		AbortSignal.prototype.addEventListener = function (type, listener, options) {
			if (this === signal && type === 'abort') live++;
			return add.call(this, type, listener, options);
		};
		AbortSignal.prototype.removeEventListener = function (type, listener, options) {
			if (this === signal && type === 'abort') live--;
			return remove.call(this, type, listener, options);
		};
		try {
			const response = await defaultIngestFetch()(`http://127.0.0.1:${server.port}/`, {
				method: 'POST',
				body: '{}',
				signal,
			});
			expect(response.ok).toBe(true);
			expect(live).toBe(0);
			controller.abort();
			expect(live).toBe(0);
		} finally {
			AbortSignal.prototype.addEventListener = add;
			AbortSignal.prototype.removeEventListener = remove;
			server.stop();
		}
	});

	test('a 204 without Content-Length is complete before the socket closes', async () => {
		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			async fetch(request) {
				await request.arrayBuffer();
				return new Response(null, { status: 204 });
			},
		});
		try {
			const started = Date.now();
			const response = await defaultIngestFetch()(`http://127.0.0.1:${server.port}/`, {
				method: 'POST',
				body: '{}',
			});
			expect(response.status).toBe(204);
			expect(Date.now() - started).toBeLessThan(1_000);
		} finally {
			server.stop(true);
		}
	});

	test('a slow response after TCP connect is not killed by the connect timer', async () => {
		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			async fetch() {
				await Bun.sleep(2_500);
				return Response.json({ ok: true });
			},
		});
		try {
			const response = await defaultIngestFetch()(`http://127.0.0.1:${server.port}/`, {
				method: 'POST',
				body: '{}',
			});
			expect(response.ok).toBe(true);
		} finally {
			server.stop();
		}
	}, 10_000);
});
