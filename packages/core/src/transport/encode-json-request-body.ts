import { gzipSync } from 'node:zlib';

const GZIP_JSON_THRESHOLD_BYTES = 10 * 1024; // 10 KB

export const encodeJsonRequestBody = (
	payload: unknown,
	gzipThresholdBytes = GZIP_JSON_THRESHOLD_BYTES,
): { body: string | Uint8Array<ArrayBuffer>; gzip: boolean } => {
	const json = JSON.stringify(payload);
	if (Buffer.byteLength(json, 'utf8') < gzipThresholdBytes) {
		return { body: json, gzip: false };
	}
	const compressed = gzipSync(json);
	// Fresh ArrayBuffer-backed view — fetch BodyInit rejects Buffer's ArrayBufferLike.
	const body = new Uint8Array(compressed.byteLength);
	body.set(compressed);
	return { body, gzip: true };
};
