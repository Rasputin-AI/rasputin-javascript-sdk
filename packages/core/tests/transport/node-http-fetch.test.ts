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
			const encoded = encodeJsonRequestBody({ pad: 'x'.repeat(12_000) });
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
					body: { pad: 'x'.repeat(12_000) },
				},
			]);
		} finally {
			server.stop();
		}
	});
});
