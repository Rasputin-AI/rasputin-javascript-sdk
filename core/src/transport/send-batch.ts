import { gzipSync } from 'node:zlib';
import type { IngestEvent } from '../create-ingest-event/create-ingest-event-types';
import type { IngestSummary } from '../suppression/suppression-types';
import type { TransportFetch } from './transport-types';

type SendBatchOptions = {
	ingestUrl: string;
	projectApiKey: string;
	events: IngestEvent[];
	summaries?: IngestSummary[];
	idempotencyKey?: string;
	sdkVersion?: string;
	sdkName?: string;
	gzipThresholdBytes: number;
	maxRetries: number;
	fetch: TransportFetch;
	signal?: AbortSignal;
};

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}

		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			'abort',
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});

const backoffMs = (attempt: number) => {
	const base = Math.min(30_000, 500 * 2 ** attempt);
	return Math.floor(base * (0.5 + Math.random()));
};

const retryAfterMs = (response: Response): number | null => {
	const header = response.headers.get('retry-after');
	if (!header) return null;
	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const date = Date.parse(header);
	return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
};

/** POST `{ events, summaries? }` with Bearer auth, optional gzip, retries on 429/5xx/network. */
export const sendBatch = async (
	options: SendBatchOptions,
): Promise<'ok' | 'dropped' | 'failed'> => {
	const summaries = options.summaries ?? [];

	let payload: {
		events: IngestEvent[];
		summaries?: IngestSummary[];
		sdk_version?: string;
		sdk_name?: string;
		idempotency_key?: string;
	};
	if (summaries.length > 0) {
		payload = { events: options.events, summaries };
	} else {
		payload = { events: options.events };
	}
	if (options.sdkVersion) payload.sdk_version = options.sdkVersion;
	if (options.sdkName) payload.sdk_name = options.sdkName;
	if (options.idempotencyKey) payload.idempotency_key = options.idempotencyKey;

	const json = JSON.stringify(payload);

	const headers: Record<string, string> = {
		Authorization: `Bearer ${options.projectApiKey}`,
		'Content-Type': 'application/json',
		Accept: 'application/json',
	};

	let body: string | Uint8Array<ArrayBuffer> = json;
	if (Buffer.byteLength(json, 'utf8') >= options.gzipThresholdBytes) {
		const compressed = gzipSync(json);
		// Fresh ArrayBuffer-backed view — satisfies fetch's BodyInit (not ArrayBufferLike from Buffer).
		const bytes = new Uint8Array(compressed.byteLength);
		bytes.set(compressed);
		body = bytes;
		headers['Content-Encoding'] = 'gzip';
	}

	for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
		if (options.signal?.aborted) return 'failed';

		try {
			const response = await options.fetch(options.ingestUrl, {
				method: 'POST',
				headers,
				body,
				signal: options.signal,
			});

			if (response.ok) return 'ok';

			if (response.status === 429) {
				if (attempt === options.maxRetries) return 'failed';
				const wait = retryAfterMs(response) ?? backoffMs(attempt);
				await sleep(wait, options.signal);
				continue;
			}

			// Malformed / unauthorized — never succeeds
			if (response.status >= 400 && response.status < 500) return 'dropped';

			if (attempt === options.maxRetries) return 'failed';
			await sleep(backoffMs(attempt), options.signal);
		} catch {
			if (options.signal?.aborted) return 'failed';
			if (attempt === options.maxRetries) return 'failed';
			await sleep(backoffMs(attempt), options.signal);
		}
	}

	return 'failed';
};
