/**
 * Browser ingest transport.
 *
 * Bounded queue and page-lifecycle flush. Large snapshots must not block
 * navigation; losing telemetry is preferred over delaying unload.
 */
import type { IngestSummary } from '@rasputin-ai/core';
import type { BrowserIngestEvent } from './ingest-types';
import type { RasputinBrowserTransportStats } from './public-types';

type BrowserTransportFetch = (
	input: string,
	init?: RequestInit,
) => Promise<{ status: number; ok: boolean }>;

type Queued =
	| { kind: 'event'; event: BrowserIngestEvent; bytes: number; deliveryKey?: string }
	| { kind: 'summary'; summary: IngestSummary; bytes: number; deliveryKey?: string };

const KEEPALIVE_MAX_BYTES = 60 * 1024;

type CreateBrowserTransportOptions = {
	ingestUrl: string;
	publicKey: string;
	sdkName: string;
	sdkVersion: string;
	scrubPii?: boolean;
	enabled: boolean;
	fetch?: BrowserTransportFetch;
	beforeFlush?: () => void;
	maxQueueSize?: number;
	maxQueueBytes?: number;
	batchSize?: number;
	flushIntervalMs?: number;
	maxRetries?: number;
};

const DEFAULTS = {
	maxQueueSize: 40,
	maxQueueBytes: 256 * 1024,
	batchSize: 8,
	flushIntervalMs: 8_000,
	maxRetries: 3,
} as const;

const utf8 = new TextEncoder();

const encodedBytes = (value: unknown): number => {
	try {
		return utf8.encode(JSON.stringify(value)).byteLength;
	} catch {
		return 256;
	}
};

const isOnline = (): boolean => {
	const nav = Reflect.get(globalThis, 'navigator');
	if (!nav || typeof nav !== 'object' || !('onLine' in nav)) return true;
	return Reflect.get(nav, 'onLine') !== false;
};

const defaultFetch: BrowserTransportFetch = async (input, init) => {
	const response = await fetch(input, init);
	return { status: response.status, ok: response.ok };
};

const backoffMs = (attempt: number) => Math.min(8_000, 400 * 2 ** attempt);

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (ms <= 0 || signal?.aborted) {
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

export const createBrowserTransport = (options: CreateBrowserTransportOptions) => {
	const enabled = options.enabled;
	const maxQueueSize = options.maxQueueSize ?? DEFAULTS.maxQueueSize;
	const maxQueueBytes = options.maxQueueBytes ?? DEFAULTS.maxQueueBytes;
	const batchSize = options.batchSize ?? DEFAULTS.batchSize;
	const flushIntervalMs = options.flushIntervalMs ?? DEFAULTS.flushIntervalMs;
	const maxRetries = options.maxRetries ?? DEFAULTS.maxRetries;
	const fetchFn = options.fetch ?? defaultFetch;
	const queue: Queued[] = [];
	let queuedBytes = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	let flushing: Promise<void> | undefined;
	let closed = false;
	let enqueued = 0;
	let droppedIncoming = 0;
	let droppedQueued = 0;
	let droppedKeepalive = 0;
	let deliverySeq = 0;
	let flushesStarted = 0;
	let sendAttempts = 0;
	let sendRetries = 0;
	let batchesSucceeded = 0;
	let batchesDropped = 0;
	let batchesFailed = 0;
	let networkErrors = 0;
	let rateLimitedResponses = 0;
	let serverErrorResponses = 0;
	let lastFailureKind: RasputinBrowserTransportStats['lastFailureKind'] = null;
	let lastFailureStatusCode: number | null = null;
	let uninstallLifecycle = () => {};

	const dropOldest = () => {
		const removed = queue.shift();
		if (!removed) return;
		queuedBytes = Math.max(0, queuedBytes - removed.bytes);
		droppedQueued += 1;
	};

	const push = (item: Queued) => {
		if (!enabled || closed) return;
		if (item.bytes > maxQueueBytes) {
			droppedIncoming += 1;
			return;
		}
		while (queue.length >= maxQueueSize || queuedBytes + item.bytes > maxQueueBytes) {
			if (queue.length === 0) {
				droppedIncoming += 1;
				return;
			}
			dropOldest();
		}
		queue.push(item);
		queuedBytes += item.bytes;
		enqueued += 1;
	};

	const enqueue = (event: BrowserIngestEvent) => {
		push({ kind: 'event', event, bytes: encodedBytes(event) });
	};

	const enqueueSummary = (summary: IngestSummary) => {
		push({ kind: 'summary', summary, bytes: encodedBytes(summary) });
	};

	const authHeaders = {
		authorization: `Bearer ${options.publicKey}`,
		'content-type': 'application/json',
	};

	const nextDeliveryKey = () =>
		`b_${(++deliverySeq).toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

	const takeDelivery = (mode: 'normal' | 'unload'): Queued[] => {
		const first = queue[0];
		if (!first) return [];
		if (first.deliveryKey) {
			const key = first.deliveryKey;
			const taken: Queued[] = [];
			while (queue[0]?.deliveryKey === key) {
				const item = queue.shift();
				if (item) taken.push(item);
			}
			return taken;
		}
		const taken = queue.splice(0, mode === 'unload' ? queue.length : batchSize);
		const key = nextDeliveryKey();
		for (const item of taken) item.deliveryKey = key;
		return taken;
	};

	const encodeBatch = (
		events: BrowserIngestEvent[],
		summaries: IngestSummary[],
		idempotencyKey: string,
	) =>
		JSON.stringify({
			events,
			...(summaries.length > 0 ? { summaries } : {}),
			sdk_version: options.sdkVersion,
			sdk_name: options.sdkName,
			scrub_pii: options.scrubPii !== false,
			idempotency_key: idempotencyKey,
		});

	const shrinkUnloadBody = (
		events: BrowserIngestEvent[],
		summaries: IngestSummary[],
		idempotencyKey: string,
	):
		| { body: string; events: BrowserIngestEvent[]; summaries: IngestSummary[]; omitted: number }
		| { tooLarge: true; omitted: number } => {
		const total = events.length + summaries.length;
		const candidates: Array<{ events: BrowserIngestEvent[]; summaries: IngestSummary[] }> = [
			{ events, summaries },
			{ events, summaries: [] },
			{ events: events.slice(0, 1), summaries: [] },
		];
		for (const candidate of candidates) {
			const body = encodeBatch(candidate.events, candidate.summaries, idempotencyKey);
			if (utf8.encode(body).byteLength <= KEEPALIVE_MAX_BYTES) {
				return {
					body,
					events: candidate.events,
					summaries: candidate.summaries,
					omitted: total - candidate.events.length - candidate.summaries.length,
				};
			}
		}
		return { tooLarge: true, omitted: total };
	};

	const sendBatch = async (
		events: BrowserIngestEvent[],
		summaries: IngestSummary[],
		mode: 'normal' | 'unload',
		idempotencyKey: string,
	) => {
		if (mode === 'unload') {
			const shrunk = shrinkUnloadBody(events, summaries, idempotencyKey);
			if ('tooLarge' in shrunk) {
				droppedKeepalive += shrunk.omitted;
				droppedQueued += shrunk.omitted;
				batchesDropped += 1;
				lastFailureKind = 'too_large';
				return 'dropped' as const;
			}
			if (shrunk.omitted > 0) {
				droppedKeepalive += shrunk.omitted;
				droppedQueued += shrunk.omitted;
			}
			// sendBeacon cannot set Authorization, so keepalive fetch carries the DSN.
			try {
				sendAttempts += 1;
				const response = await fetchFn(options.ingestUrl, {
					method: 'POST',
					headers: authHeaders,
					body: shrunk.body,
					keepalive: true,
				});
				if (response.ok) {
					batchesSucceeded += 1;
					return 'ok' as const;
				}
				droppedKeepalive += shrunk.events.length + shrunk.summaries.length;
				droppedQueued += shrunk.events.length + shrunk.summaries.length;
				batchesDropped += 1;
				lastFailureKind = 'non_retryable_http';
				lastFailureStatusCode = response.status;
				return 'dropped' as const;
			} catch {
				droppedKeepalive += shrunk.events.length + shrunk.summaries.length;
				droppedQueued += shrunk.events.length + shrunk.summaries.length;
				batchesDropped += 1;
				lastFailureKind = 'network_error';
				return 'dropped' as const;
			}
		}

		const body = encodeBatch(events, summaries, idempotencyKey);
		for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
			if (attempt > 0) {
				if (!isOnline()) return 'failed' as const;
				sendRetries += 1;
				await sleep(backoffMs(attempt - 1));
			}
			try {
				sendAttempts += 1;
				const response = await fetchFn(options.ingestUrl, {
					method: 'POST',
					headers: authHeaders,
					body,
				});
				if (response.ok) {
					batchesSucceeded += 1;
					return 'ok' as const;
				}
				lastFailureStatusCode = response.status;
				if (response.status === 429) {
					rateLimitedResponses += 1;
					lastFailureKind = 'rate_limited';
					continue;
				}
				if (response.status >= 500) {
					serverErrorResponses += 1;
					lastFailureKind = 'server_error';
					continue;
				}
				batchesDropped += 1;
				lastFailureKind = 'non_retryable_http';
				return 'dropped' as const;
			} catch {
				networkErrors += 1;
				lastFailureKind = 'network_error';
			}
		}
		batchesFailed += 1;
		return 'failed' as const;
	};

	const flush = async (mode: 'normal' | 'unload' = 'normal') => {
		options.beforeFlush?.();
		if (!enabled || queue.length === 0) return;
		if (flushing) {
			if (mode === 'unload') return;
			await flushing;
			return;
		}
		flushing = (async () => {
			flushesStarted += 1;
			while (queue.length > 0) {
				if (mode === 'normal' && !isOnline()) return;
				const take = takeDelivery(mode);
				queuedBytes = queue.reduce((sum, item) => sum + item.bytes, 0);
				const events = take.flatMap((item) => (item.kind === 'event' ? [item.event] : []));
				const summaries = take.flatMap((item) => (item.kind === 'summary' ? [item.summary] : []));
				const idempotencyKey = take[0]?.deliveryKey ?? nextDeliveryKey();
				const outcome = await sendBatch(events, summaries, mode, idempotencyKey);
				if (outcome === 'failed' && mode === 'normal') {
					queue.unshift(...take);
					queuedBytes = queue.reduce((sum, item) => sum + item.bytes, 0);
					return;
				}
				if (mode === 'unload') {
					if (outcome !== 'ok' && queue.length > 0) {
						droppedKeepalive += queue.length;
						droppedQueued += queue.length;
						queue.length = 0;
						queuedBytes = 0;
					}
					if (outcome !== 'ok') return;
				}
			}
		})();
		try {
			await flushing;
		} finally {
			flushing = undefined;
		}
	};

	const startTimer = () => {
		if (timer || !enabled) return;
		timer = setInterval(() => {
			void flush('normal');
		}, flushIntervalMs);
	};

	const installLifecycle = () => {
		const target = Reflect.get(globalThis, 'window');
		if (!target || typeof target !== 'object' || !('addEventListener' in target)) return;
		const onHide = () => {
			void flush('unload');
		};
		const onOnline = () => {
			void flush('normal');
		};
		try {
			target.addEventListener('pagehide', onHide);
			target.addEventListener('online', onOnline);
		} catch {
			return;
		}
		uninstallLifecycle = () => {
			try {
				target.removeEventListener('pagehide', onHide);
				target.removeEventListener('online', onOnline);
			} catch {
				// Ignore host teardown races.
			}
		};
	};

	if (enabled) {
		startTimer();
		installLifecycle();
	}

	return {
		enqueue,
		enqueueSummary,
		flush: async (_timeoutMs?: number) => {
			try {
				await flush('normal');
			} catch {
				// never throw into the host
			}
		},
		close: async () => {
			closed = true;
			if (timer) clearInterval(timer);
			timer = undefined;
			uninstallLifecycle();
			try {
				await flush('unload');
			} catch {
				// never throw into the host
			}
			queue.length = 0;
			queuedBytes = 0;
		},
		getStats: (): RasputinBrowserTransportStats => ({
			queued: queue.length,
			enqueued,
			droppedIncoming,
			droppedQueued,
			droppedKeepalive,
			droppedTotal: droppedIncoming + droppedQueued,
			flushesStarted,
			sendAttempts,
			sendRetries,
			batchesSucceeded,
			batchesDropped,
			batchesFailed,
			networkErrors,
			rateLimitedResponses,
			serverErrorResponses,
			lastFailureKind,
			lastFailureStatusCode,
		}),
	};
};
