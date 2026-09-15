/**
 * Posts one ingest batch with gzip, retries, and abort. Isolated from the queue so tests can cover
 * HTTP failure kinds without standing up the full transport lifecycle.
 */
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
	requestTimeoutMs?: number;
};

export type SendBatchFailureKind =
	| 'aborted'
	| 'network_error'
	| 'rate_limited'
	| 'server_error'
	| 'non_retryable_http';

export type SendBatchResult = {
	outcome: 'ok' | 'dropped' | 'failed';
	attempts: number;
	retries: number;
	networkErrors: number;
	rateLimitedResponses: number;
	serverErrorResponses: number;
	aborted: boolean;
	failureKind: SendBatchFailureKind | null;
	statusCode: number | null;
};

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (ms <= 0 || signal?.aborted) {
			resolve();
			return;
		}

		const timer = setTimeout(resolve, ms);
		timer.unref?.();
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

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

const fetchUntilAborted = (
	fetchFn: TransportFetch,
	url: string,
	init: RequestInit & { signal: AbortSignal },
): Promise<Response> =>
	new Promise((resolve, reject) => {
		if (init.signal.aborted) {
			reject(abortError());
			return;
		}
		const onAbort = () => reject(abortError());
		init.signal.addEventListener('abort', onAbort, { once: true });
		void fetchFn(url, init).then(
			(value) => {
				init.signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				init.signal.removeEventListener('abort', onAbort);
				reject(error);
			},
		);
	});

const retryAfterMs = (response: Response): number | null => {
	const header = response.headers.get('retry-after');
	if (!header) return null;
	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const date = Date.parse(header);
	return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
};

/** POST `{ events, summaries? }` with Bearer auth, optional gzip, retries on 429/5xx/network. */
export const sendBatch = async (options: SendBatchOptions): Promise<SendBatchResult> => {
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
	let attempts = 0;
	let networkErrors = 0;
	let rateLimitedResponses = 0;
	let serverErrorResponses = 0;
	const result = (
		outcome: SendBatchResult['outcome'],
		failureKind: SendBatchFailureKind | null = null,
		statusCode: number | null = null,
	): SendBatchResult => ({
		outcome,
		attempts,
		retries: Math.max(0, attempts - 1),
		networkErrors,
		rateLimitedResponses,
		serverErrorResponses,
		aborted: failureKind === 'aborted',
		failureKind,
		statusCode,
	});

	const abortAfter = (ms: number): { signal: AbortSignal; cancel: () => void } => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), ms);
		timer.unref?.();
		return { signal: controller.signal, cancel: () => clearTimeout(timer) };
	};

	const requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
	const json = JSON.stringify(payload);
	const jsonBytes = Buffer.byteLength(json, 'utf8');

	const headers: Record<string, string> = {
		Authorization: `Bearer ${options.projectApiKey}`,
		'Content-Type': 'application/json',
		Accept: 'application/json',
	};

	let body: string | Uint8Array<ArrayBuffer> = json;
	if (jsonBytes >= options.gzipThresholdBytes) {
		const compressed = gzipSync(json);
		// Fresh ArrayBuffer-backed view — satisfies fetch's BodyInit (not ArrayBufferLike from Buffer).
		const bytes = new Uint8Array(compressed.byteLength);
		bytes.set(compressed);
		body = bytes;
		headers['Content-Encoding'] = 'gzip';
	}

	for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
		if (options.signal?.aborted) return result('failed', 'aborted');

		attempts++;
		const timeout = abortAfter(requestTimeoutMs);
		const signal = options.signal
			? AbortSignal.any([options.signal, timeout.signal])
			: timeout.signal;
		try {
			const response = await fetchUntilAborted(options.fetch, options.ingestUrl, {
				method: 'POST',
				headers,
				body,
				signal,
			});

			if (response.ok) return result('ok');

			if (response.status === 429) {
				rateLimitedResponses++;
				if (attempt === options.maxRetries)
					return result('failed', 'rate_limited', response.status);
				const wait = retryAfterMs(response) ?? backoffMs(attempt);
				await sleep(wait, options.signal);
				continue;
			}

			// Malformed / unauthorized — never succeeds
			if (response.status >= 400 && response.status < 500) {
				return result('dropped', 'non_retryable_http', response.status);
			}

			serverErrorResponses++;
			if (attempt === options.maxRetries) return result('failed', 'server_error', response.status);
			await sleep(backoffMs(attempt), options.signal);
		} catch (error) {
			if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
				return result('failed', 'aborted');
			}
			networkErrors++;
			if (attempt === options.maxRetries) return result('failed', 'network_error');
			await sleep(backoffMs(attempt), options.signal);
		} finally {
			timeout.cancel();
		}
	}

	return result('failed', options.signal?.aborted ? 'aborted' : 'network_error');
};
