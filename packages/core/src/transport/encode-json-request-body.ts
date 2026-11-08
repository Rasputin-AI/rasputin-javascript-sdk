import { gzip, gzipSync } from 'node:zlib';
import { GZIP_LEVEL, GZIP_THRESHOLD_BYTES } from './experimental-settings';

const abortError = () => {
	const error = new Error('The operation was aborted');
	error.name = 'AbortError';
	return error;
};

const gzipOptions = (gzipLevel: number | undefined) =>
	gzipLevel === undefined ? undefined : { level: gzipLevel };

const toRaw = (payload: unknown): string | Uint8Array => {
	if (typeof payload === 'string' || payload instanceof Uint8Array) return payload;
	return JSON.stringify(payload);
};

const gzipSyncPayload = (raw: string | Uint8Array, gzipLevel: number | undefined) => {
	const options = gzipOptions(gzipLevel);
	return options ? gzipSync(raw, options) : gzipSync(raw);
};

const gzipAsyncPayload = (
	raw: string | Uint8Array,
	gzipLevel: number | undefined,
	signal: AbortSignal | undefined,
) =>
	new Promise<Buffer>((resolve, reject) => {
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
		if (signal?.aborted) onAbort();
		const options = gzipOptions(gzipLevel);
		if (options) gzip(raw, options, finish);
		else gzip(raw, finish);
	});

export const encodeJsonRequestBody = (
	payload: unknown,
	gzipThresholdBytes = GZIP_THRESHOLD_BYTES,
	gzipLevel = GZIP_LEVEL,
): { body: string | Uint8Array<ArrayBuffer>; gzip: boolean; rawBytes: number } => {
	const raw = toRaw(payload);
	const rawBytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength;
	if (rawBytes < gzipThresholdBytes) {
		if (typeof raw === 'string') return { body: raw, gzip: false, rawBytes };
		const copy = new Uint8Array(raw.byteLength);
		copy.set(raw);
		return { body: copy, gzip: false, rawBytes };
	}
	const compressed = gzipSyncPayload(raw, gzipLevel);
	const body = new Uint8Array(compressed.byteLength);
	body.set(compressed);
	return { body, gzip: true, rawBytes };
};

export const encodeJsonRequestBodyAsync = async (
	payload: unknown,
	gzipThresholdBytes = GZIP_THRESHOLD_BYTES,
	signal?: AbortSignal,
	gzipLevel = GZIP_LEVEL,
): Promise<{ body: string | Uint8Array<ArrayBuffer>; gzip: boolean; rawBytes: number }> => {
	const raw = toRaw(payload);
	const rawBytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength;
	if (rawBytes < gzipThresholdBytes) {
		if (typeof raw === 'string') return { body: raw, gzip: false, rawBytes };
		const copy = new Uint8Array(raw.byteLength);
		copy.set(raw);
		return { body: copy, gzip: false, rawBytes };
	}
	if (signal?.aborted) throw abortError();
	const compressed = await gzipAsyncPayload(raw, gzipLevel, signal);
	const body = new Uint8Array(compressed.byteLength);
	body.set(compressed);
	return { body, gzip: true, rawBytes };
};
