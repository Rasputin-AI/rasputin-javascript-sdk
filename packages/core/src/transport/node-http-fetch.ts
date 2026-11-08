import * as net from 'node:net';
import * as tls from 'node:tls';
import type { TransportFetch } from './transport-types';

const CONNECT_TIMEOUT_MS = 2_000;

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

const connectTimeoutError = () =>
	Object.assign(new Error('connect timeout'), { name: 'ConnectTimeoutError' });

const headerRecord = (headers: RequestInit['headers']): Record<string, string> => {
	const view = new Headers(headers);
	const record: Record<string, string> = {};
	view.forEach((value, key) => {
		record[key] = value;
	});
	return record;
};

const toBuffer = (body: RequestInit['body']): Buffer => {
	if (body == null) return Buffer.alloc(0);
	if (typeof body === 'string') return Buffer.from(body);
	if (ArrayBuffer.isView(body)) {
		return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	}
	if (body instanceof ArrayBuffer) return Buffer.from(body);
	return Buffer.alloc(0);
};

const encodeHttpRequest = (url: URL, init?: RequestInit): Buffer => {
	const method = (init?.method ?? 'GET').toUpperCase();
	const path = `${url.pathname}${url.search}` || '/';
	const headers = headerRecord(init?.headers);
	const body = toBuffer(init?.body ?? null);
	if (body.length > 0 && headers['content-length'] === undefined) {
		headers['content-length'] = String(body.length);
	}
	if (headers.host === undefined) headers.host = url.host;
	if (headers.connection === undefined) headers.connection = 'close';
	const head = [`${method} ${path} HTTP/1.1`];
	for (const [key, value] of Object.entries(headers)) {
		head.push(`${key}: ${value}`);
	}
	return Buffer.concat([Buffer.from(`${head.join('\r\n')}\r\n\r\n`), body]);
};

const tryDecodeChunked = (raw: Buffer): Buffer | null => {
	const parts: Buffer[] = [];
	let offset = 0;
	for (;;) {
		const lineEnd = raw.indexOf('\r\n', offset);
		if (lineEnd < 0) return null;
		const size = Number.parseInt(raw.subarray(offset, lineEnd).toString('ascii'), 16);
		if (!Number.isFinite(size) || size < 0) throw new Error('invalid chunk size');
		const dataStart = lineEnd + 2;
		if (size === 0) return raw.length < dataStart + 2 ? null : Buffer.concat(parts);
		const dataEnd = dataStart + size;
		if (raw.length < dataEnd + 2) return null;
		parts.push(raw.subarray(dataStart, dataEnd));
		offset = dataEnd + 2;
	}
};

// BodyInit rejects Buffer's ArrayBufferLike backing store.
const toResponseBody = (buf: Buffer): Uint8Array<ArrayBuffer> => {
	const copy = new Uint8Array(buf.byteLength);
	copy.set(buf);
	return copy;
};

const tryParseHttpResponse = (raw: Buffer, connectionClosed: boolean): Response | null => {
	const split = raw.indexOf('\r\n\r\n');
	if (split < 0) return null;
	const lines = raw.subarray(0, split).toString('latin1').split('\r\n');
	const status = /^HTTP\/\d\.\d (\d{3})/.exec(lines[0] ?? '');
	if (!status) throw new Error('invalid HTTP response');
	const headers = new Headers();
	for (const line of lines.slice(1)) {
		const colon = line.indexOf(':');
		if (colon < 0) continue;
		headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
	}
	const statusCode = Number(status[1]);
	const body = raw.subarray(split + 4);
	if (headers.get('transfer-encoding')?.toLowerCase().includes('chunked')) {
		const decoded = tryDecodeChunked(body);
		return decoded === null
			? null
			: new Response(toResponseBody(decoded), { status: statusCode, headers });
	}
	const lengthHeader = headers.get('content-length');
	if (lengthHeader !== null) {
		const length = Number(lengthHeader);
		if (!Number.isInteger(length) || length < 0) throw new Error('invalid content-length');
		if (body.length < length) return null;
		return new Response(toResponseBody(body.subarray(0, length)), {
			status: statusCode,
			headers,
		});
	}
	// 1xx / 204 / 304 never carry a body. Waiting for close hangs keep-alive.
	if (statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200)) {
		return new Response(null, { status: statusCode, headers });
	}

	return connectionClosed
		? new Response(toResponseBody(body), { status: statusCode, headers })
		: null;
};

/**
 * fetch and Bun's node:http ignore abort/unref during SYN_SENT and pin process
 * exit. net.Socket destroy() actually cancels that connect. The 2s timer is
 * connect-only; once TCP is up, the caller's abort signal bounds the wait.
 */
export const defaultIngestFetch = (): TransportFetch => (input, init) =>
	new Promise((resolve, reject) => {
		let parsed: URL;
		try {
			parsed = new URL(String(input));
		} catch (error) {
			reject(error);
			return;
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			reject(new Error(`unsupported protocol: ${parsed.protocol}`));
			return;
		}
		if (init?.signal?.aborted) {
			reject(abortError());
			return;
		}

		const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
		const socket =
			parsed.protocol === 'https:'
				? tls.connect({ host: parsed.hostname, port, servername: parsed.hostname })
				: net.connect({ host: parsed.hostname, port });
		// Otherwise a SYN_SENT ingest holds a short-lived process until OS TCP timeout.
		socket.unref();

		let settled = false;
		let sent = false;
		let connectTimer: ReturnType<typeof setTimeout> | undefined;
		let buf = Buffer.alloc(0);

		// { once: true } only removes an abort listener when abort fires. A finished
		// request would otherwise pin the socket and body on a long-lived signal.
		function finish(error: Error | null, response?: Response) {
			if (settled) return;
			settled = true;
			init?.signal?.removeEventListener('abort', onAbort);
			if (connectTimer) {
				clearTimeout(connectTimer);
				connectTimer = undefined;
			}
			buf = Buffer.alloc(0);
			socket.removeListener('secureConnect', onConnected);
			socket.removeListener('connect', onConnected);
			socket.removeListener('data', onData);
			socket.removeListener('end', onEnd);
			socket.removeListener('error', onError);
			socket.destroy();
			if (error) reject(error);
			else if (response) resolve(response);
		}

		function onAbort() {
			finish(abortError());
		}

		function onConnected() {
			if (settled || sent) return;
			sent = true;
			if (connectTimer) {
				clearTimeout(connectTimer);
				connectTimer = undefined;
			}
			try {
				socket.write(encodeHttpRequest(parsed, init));
			} catch (error) {
				finish(error instanceof Error ? error : new Error(String(error)));
			}
		}

		function onData(chunk: Buffer) {
			buf = Buffer.concat([buf, chunk]);
			try {
				const response = tryParseHttpResponse(buf, false);
				if (response) finish(null, response);
			} catch (error) {
				finish(error instanceof Error ? error : new Error(String(error)));
			}
		}

		function onEnd() {
			try {
				const response = tryParseHttpResponse(buf, true);
				if (response) finish(null, response);
				else finish(new Error('incomplete HTTP response'));
			} catch (error) {
				finish(error instanceof Error ? error : new Error(String(error)));
			}
		}

		function onError(error: Error) {
			finish(error);
		}

		// Ref'd so this abort still runs when the socket is unref'd (Bun would skip it).
		connectTimer = setTimeout(() => {
			// Bun can deliver 'connect' before a due timer; don't kill a live request.
			if (sent || settled) return;
			finish(connectTimeoutError());
		}, CONNECT_TIMEOUT_MS);

		if (parsed.protocol === 'https:') {
			socket.once('secureConnect', onConnected);
		} else {
			socket.once('connect', onConnected);
			if (socket.remoteAddress) onConnected();
		}

		init?.signal?.addEventListener('abort', onAbort);
		if (init?.signal?.aborted) finish(abortError());

		socket.on('data', onData);
		socket.on('end', onEnd);
		socket.on('error', onError);
	});
