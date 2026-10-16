/**
 * Posts one ingest batch with gzip and retries. The caller owns abort: this
 * module does not arm its own timer.
 */
import type { IngestEvent } from '../create-ingest-event/create-ingest-event-types';
import type { IngestSummary } from '../suppression/suppression-types';
import { encodeJsonRequestBodyAsync } from './encode-json-request-body';
import { GZIP_LEVEL } from './experimental-settings';
import type { TransportFetch } from './transport-types';

type IngestBatchPayload = {
	events: IngestEvent[];
	summaries?: IngestSummary[];
	sdk_version?: string;
	sdk_name?: string;
	scrub_pii?: boolean;
	redact_keys?: string[];
	idempotency_key?: string;
};

type SendBatchOptions = {
	ingestUrl: string;
	projectApiKey: string;
	events: IngestEvent[];
	summaries?: IngestSummary[];
	idempotencyKey?: string;
	sdkVersion?: string;
	sdkName?: string;
	scrubPii?: boolean;
	redactKeys?: string[];
	gzipThresholdBytes: number;
	gzipLevel?: number;
	maxRetries: number;
	fetch: TransportFetch;
	signal: AbortSignal;
	onEncodedBytes?: (bytes: number) => void;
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
	eventGroupingRefs: (string | null)[];
	summaryGroupingRefs: (string | null)[];
};

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (ms <= 0) {
			resolve();
			return;
		}

		const timer = setTimeout(resolve, ms);
		timer.unref?.();
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal.addEventListener('abort', onAbort, { once: true });
		if (signal.aborted) onAbort();
	});

const backoffMs = (attempt: number) => {
	const base = Math.min(30_000, 500 * 2 ** attempt);
	return Math.floor(base * (0.5 + Math.random()));
};

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

// Tests inject a fetch that ignores AbortSignal; settle even if the request hangs.
const fetchUntilAborted = (
	fetchFn: TransportFetch,
	url: string,
	init: RequestInit & { signal: AbortSignal },
): Promise<Response> =>
	new Promise((resolve, reject) => {
		const onAbort = () => reject(abortError());
		init.signal.addEventListener('abort', onAbort, { once: true });
		if (init.signal.aborted) {
			init.signal.removeEventListener('abort', onAbort);
			reject(abortError());
			return;
		}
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

const asRefList = (value: unknown): (string | null)[] => {
	if (!Array.isArray(value)) return [];
	return value.map((entry) => (typeof entry === 'string' ? entry : null));
};

const readGroupingRefs = async (
	response: Response,
): Promise<{
	eventGroupingRefs: (string | null)[];
	summaryGroupingRefs: (string | null)[];
}> => {
	try {
		const body: unknown = await response.json();
		const payload =
			typeof body === 'object' &&
			body !== null &&
			'payload' in body &&
			typeof body.payload === 'object' &&
			body.payload !== null
				? body.payload
				: body;

		if (typeof payload !== 'object' || payload === null) {
			return { eventGroupingRefs: [], summaryGroupingRefs: [] };
		}

		const record = payload as Record<string, unknown>;
		return {
			eventGroupingRefs: asRefList(record.event_grouping_refs),
			summaryGroupingRefs: asRefList(record.summary_grouping_refs),
		};
	} catch {
		return { eventGroupingRefs: [], summaryGroupingRefs: [] };
	}
};

/** POST `{ events, summaries? }` with Bearer auth, optional gzip, retries on 429/5xx/network. */
export const sendBatch = async (options: SendBatchOptions): Promise<SendBatchResult> => {
	const summaries = options.summaries ?? [];
	const { signal } = options;

	let payload: IngestBatchPayload;
	if (summaries.length > 0) {
		payload = { events: options.events, summaries };
	} else {
		payload = { events: options.events };
	}
	if (options.sdkVersion) payload.sdk_version = options.sdkVersion;
	if (options.sdkName) payload.sdk_name = options.sdkName;
	payload.scrub_pii = options.scrubPii === true;
	if (options.redactKeys && options.redactKeys.length > 0) payload.redact_keys = options.redactKeys;
	if (options.idempotencyKey) payload.idempotency_key = options.idempotencyKey;
	let attempts = 0;
	let networkErrors = 0;
	let rateLimitedResponses = 0;
	let serverErrorResponses = 0;
	const result = (
		outcome: SendBatchResult['outcome'],
		failureKind: SendBatchFailureKind | null = null,
		statusCode: number | null = null,
		eventGroupingRefs: (string | null)[] = [],
		summaryGroupingRefs: (string | null)[] = [],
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
		eventGroupingRefs,
		summaryGroupingRefs,
	});

	let encoded: Awaited<ReturnType<typeof encodeJsonRequestBodyAsync>>;
	try {
		encoded = await encodeJsonRequestBodyAsync(
			JSON.stringify(payload),
			options.gzipThresholdBytes,
			signal,
			options.gzipLevel ?? GZIP_LEVEL,
		);
	} catch {
		return result('failed', signal.aborted ? 'aborted' : 'network_error');
	}
	const compressedBytes =
		encoded.gzip && encoded.body instanceof Uint8Array ? encoded.body.byteLength : 0;
	options.onEncodedBytes?.(encoded.rawBytes + compressedBytes);
	const { body, gzip } = encoded;
	const headers: Record<string, string> = {
		Authorization: `Bearer ${options.projectApiKey}`,
		'Content-Type': 'application/json',
		Accept: 'application/json',
	};
	if (gzip) headers['Content-Encoding'] = 'gzip';

	for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
		if (signal.aborted) return result('failed', 'aborted');

		attempts++;
		try {
			const response = await fetchUntilAborted(options.fetch, options.ingestUrl, {
				method: 'POST',
				headers,
				body,
				signal,
			});

			if (response.ok) {
				const refs = await readGroupingRefs(response);
				return result(
					'ok',
					null,
					response.status,
					refs.eventGroupingRefs,
					refs.summaryGroupingRefs,
				);
			}

			if (response.status === 429) {
				rateLimitedResponses++;
				if (attempt === options.maxRetries)
					return result('failed', 'rate_limited', response.status);
				const wait = retryAfterMs(response) ?? backoffMs(attempt);
				await sleep(wait, signal);
				continue;
			}

			// Malformed / unauthorized — never succeeds
			if (response.status >= 400 && response.status < 500) {
				return result('dropped', 'non_retryable_http', response.status);
			}

			serverErrorResponses++;
			if (attempt === options.maxRetries) return result('failed', 'server_error', response.status);
			await sleep(backoffMs(attempt), signal);
		} catch (error) {
			if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
				return result('failed', 'aborted');
			}
			networkErrors++;
			if (attempt === options.maxRetries) return result('failed', 'network_error');
			await sleep(backoffMs(attempt), signal);
		}
	}

	return result('failed', signal.aborted ? 'aborted' : 'network_error');
};
