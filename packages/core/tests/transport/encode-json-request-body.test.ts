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
});
