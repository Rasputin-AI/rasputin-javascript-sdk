import * as http from 'node:http';
import * as https from 'node:https';
import type { TransportFetch } from './transport-types';

const headerRecord = (headers: RequestInit['headers']): Record<string, string> => {
	const view = new Headers(headers);
	const record: Record<string, string> = {};
	view.forEach((value, key) => {
		record[key] = value;
	});
	return record;
};

const writeBody = (req: http.ClientRequest, body: RequestInit['body']) => {
	if (body == null) {
		req.end();
		return;
	}
	if (typeof body === 'string') {
		req.end(body);
		return;
	}
	if (ArrayBuffer.isView(body)) {
		req.end(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
		return;
	}
	if (body instanceof ArrayBuffer) {
		req.end(Buffer.from(body));
		return;
	}
	req.end();
};

/**
 * Node and Bun `fetch` can ignore AbortSignal during SYN_SENT (Windows to an
 * unroutable address) or leave the socket open after abort. `http.request` plus
 * `destroy()` actually tears that connection down.
 */
const createNodeHttpFetch =
	(unrefSockets = false): TransportFetch =>
	(input, init) =>
		new Promise((resolve, reject) => {
			let parsed: URL;
			try {
				parsed = new URL(String(input));
			} catch (error) {
				reject(error);
				return;
			}
			const lib = parsed.protocol === 'https:' ? https : http;
			const req = lib.request(
				{
					protocol: parsed.protocol,
					hostname: parsed.hostname,
					port: parsed.port,
					path: `${parsed.pathname}${parsed.search}`,
					method: init?.method ?? 'GET',
					headers: headerRecord(init?.headers),
					agent: false,
				},
				(response) => {
					const chunks: Buffer[] = [];
					response.on('data', (chunk) => {
						chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
					});
					response.on('end', () => {
						const headers = new Headers();
						for (const [key, value] of Object.entries(response.headers)) {
							if (value === undefined) continue;
							if (Array.isArray(value)) {
								for (const item of value) headers.append(key, item);
							} else {
								headers.set(key, value);
							}
						}
						resolve(
							new Response(Buffer.concat(chunks), {
								status: response.statusCode ?? 0,
								headers,
							}),
						);
					});
				},
			);
			const abort = () => {
				req.destroy();
				reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
			};
			if (init?.signal) {
				if (init.signal.aborted) {
					abort();
					return;
				}
				init.signal.addEventListener('abort', abort, { once: true });
			}
			if (unrefSockets) {
				req.on('socket', (socket) => {
					socket.unref();
				});
			}
			req.setTimeout(60_000, abort);
			req.on('error', reject);
			writeBody(req, init?.body ?? null);
		});

export const defaultIngestFetch = (options?: { unrefSockets?: boolean }): TransportFetch => {
	return createNodeHttpFetch(options?.unrefSockets === true);
};
