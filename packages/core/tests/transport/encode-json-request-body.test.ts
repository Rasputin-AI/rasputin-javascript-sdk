import { describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import {
	encodeJsonRequestBody,
	encodeJsonRequestBodyAsync,
} from '../../src/transport/encode-json-request-body';

describe('encodeJsonRequestBody', () => {
	test('leaves small JSON uncompressed', () => {
		const encoded = encodeJsonRequestBody({ ok: true }, 100);
		expect(encoded.gzip).toBe(false);
		expect(encoded.body).toBe('{"ok":true}');
		expect(encoded.rawBytes).toBe(11);
	});

	test('gzips JSON at the threshold', () => {
		const encoded = encodeJsonRequestBody({ pad: 'x'.repeat(80) }, 20);
		expect(encoded.gzip).toBe(true);
		expect(encoded.body).toBeInstanceOf(Uint8Array);
		expect(JSON.parse(gunzipSync(encoded.body as Uint8Array).toString('utf8'))).toEqual({
			pad: 'x'.repeat(80),
		});
	});

	test('compresses above the threshold without blocking the caller', async () => {
		const encoded = await encodeJsonRequestBodyAsync({ pad: 'x'.repeat(80) }, 20);
		expect(encoded.gzip).toBe(true);
		expect(JSON.parse(gunzipSync(encoded.body as Uint8Array).toString('utf8'))).toEqual({
			pad: 'x'.repeat(80),
		});
	});

	test('shipping defaults leave payloads below 32 KiB uncompressed and gzip at the threshold with level 1', async () => {
		const under = 'x'.repeat(32_767);
		const at = 'x'.repeat(32_768);
		const below = await encodeJsonRequestBodyAsync(under);
		const compressed = await encodeJsonRequestBodyAsync(at);
		expect(below.gzip).toBe(false);
		expect(below.body).toBe(under);
		expect(compressed.gzip).toBe(true);
		expect(gunzipSync(compressed.body as Uint8Array).toString('utf8')).toBe(at);
		// Gzip XFL 4 is the fastest algorithm (RFC 1952), which zlib uses for level 1.
		expect((compressed.body as Uint8Array)[8]).toBe(4);
		const sync = encodeJsonRequestBody(at);
		expect(sync.gzip).toBe(true);
		expect(gunzipSync(sync.body as Uint8Array).toString('utf8')).toBe(at);
		expect((sync.body as Uint8Array)[8]).toBe(4);
	});
});
