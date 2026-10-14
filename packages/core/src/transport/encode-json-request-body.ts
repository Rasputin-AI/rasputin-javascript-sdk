import { gzip, gzipSync } from 'node:zlib';

const GZIP_JSON_THRESHOLD_BYTES = 10 * 1024; // 10 KB

const abortError = () => {
	const error = new Error('The operation was aborted');
	error.name = 'AbortError';
	return error;
};

export const encodeJsonRequestBody = (
	payload: unknown,
	gzipThresholdBytes = GZIP_JSON_THRESHOLD_BYTES,
): { body: string | Uint8Array<ArrayBuffer>; gzip: boolean; rawBytes: number } => {
	const json = JSON.stringify(payload);
	const rawBytes = Buffer.byteLength(json, 'utf8');
	if (rawBytes < gzipThresholdBytes) {
		return { body: json, gzip: false, rawBytes };
	}
	const compressed = gzipSync(json);
	const body = new Uint8Array(compressed.byteLength);
	body.set(compressed);
	return { body, gzip: true, rawBytes };
};

export const encodeJsonRequestBodyAsync = async (
	payload: unknown,
	gzipThresholdBytes = GZIP_JSON_THRESHOLD_BYTES,
	signal?: AbortSignal,
): Promise<{ body: string | Uint8Array<ArrayBuffer>; gzip: boolean; rawBytes: number }> => {
	const json = JSON.stringify(payload);
	const rawBytes = Buffer.byteLength(json, 'utf8');
	if (rawBytes < gzipThresholdBytes) {
		return { body: json, gzip: false, rawBytes };
	}
	if (signal?.aborted) throw abortError();
	const compressed = await new Promise<Buffer>((resolve, reject) => {
		let settled = false;
		const finish = (error: Error | null, result?: Buffer) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener('abort', onAbort);
			if (error || result === undefined) reject(error ?? new Error('gzip failed'));
			else resolve(result);
		};
		const onAbort = () => finish(abortError());
		signal?.addEventListener('abort', onAbort, { once: true });
		gzip(json, (error, result) => finish(error, result));
	});
	const body = new Uint8Array(compressed.byteLength);
	body.set(compressed);
	return { body, gzip: true, rawBytes };
};
