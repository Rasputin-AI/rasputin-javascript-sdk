/**
 * Bounded in-memory queue that batches ingest events and flushes them in the background. Successful
 * app work must not wait on telemetry, and process shutdown has to drain or drop the queue without
 * hanging the host.
 */
import type { IngestEvent } from '../create-ingest-event/create-ingest-event-types';
import type { IngestSummary } from '../suppression/suppression-types';
import { DEFAULT_INGEST_REQUEST_TIMEOUT_MS } from './default-ingest-request-timeout';
import { GZIP_LEVEL, GZIP_THRESHOLD_BYTES } from './experimental-settings';
import { defaultIngestFetch } from './node-http-fetch';
import { registerProcessShutdownHooks } from './process-shutdown-hooks';
import { type SendBatchFailureKind, sendBatch } from './send-batch';
import { createQueue } from './transport-queue';
import type { CreateTransportOptions, QueuedEvent, Transport } from './transport-types';

const DEFAULTS = {
	enabled: true,
	maxQueueSize: 500,
	maxQueueBytes: 8 * 1024 * 1024,
	batchSize: 30,
	maxBatchBytes: 1024 * 1024,
	flushIntervalMs: 5_000,
	gzipThresholdBytes: GZIP_THRESHOLD_BYTES,
	maxRetries: 5,
	installSignalHandlers: true,
	maxBatchReplays: 8,
	maxRetryBatchAgeMs: 60_000,
	shutdownFlushMs: 2_000,
} as const;

type RetryBatch = {
	items: QueuedEvent[];
	idempotencyKey: string;
	createdAt: number;
	replays: number;
};

export const createTransport = (options: CreateTransportOptions): Transport => {
	const enabled = options.enabled ?? DEFAULTS.enabled;
	const batchSize = options.batchSize ?? DEFAULTS.batchSize;
	const maxBatchBytes = DEFAULTS.maxBatchBytes;
	const flushIntervalMs = options.flushIntervalMs ?? DEFAULTS.flushIntervalMs;
	const gzipThresholdBytes = options.gzipThresholdBytes ?? DEFAULTS.gzipThresholdBytes;
	const maxRetries = options.maxRetries ?? DEFAULTS.maxRetries;
	const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_INGEST_REQUEST_TIMEOUT_MS;
	const fetchFn = options.fetch ?? defaultIngestFetch();
	const queue = createQueue(
		options.maxQueueSize ?? DEFAULTS.maxQueueSize,
		options.maxQueueBytes ?? DEFAULTS.maxQueueBytes,
	);

	let timer: ReturnType<typeof setInterval> | undefined;
	let startTimer: ReturnType<typeof setTimeout> | undefined;
	let flushing: Promise<void> | undefined;
	let closed = false;
	let shuttingDown = false;
	let retryBatch: RetryBatch | null = null;
	let flushesStarted = 0;
	let flushesJoined = 0;
	let sendAttempts = 0;
	let sendRetries = 0;
	let batchReplays = 0;
	let batchesSucceeded = 0;
	let batchesDropped = 0;
	let batchesFailed = 0;
	let flushTimeouts = 0;
	let networkErrors = 0;
	let rateLimitedResponses = 0;
	let serverErrorResponses = 0;
	let lastFailureKind: SendBatchFailureKind | null = null;
	let lastFailureStatusCode: number | null = null;
	let flushAbort: AbortController | undefined;
	let flushAbortTimer: ReturnType<typeof setTimeout> | undefined;
	let flushDeadlineMs = 0;
	let flushHoldsProcess = false;
	let inFlightBytes = 0;
	let retryBytes = 0;

	const estimateItemsBytes = (items: QueuedEvent[]): number => {
		let bytes = 0;
		for (const item of items) {
			bytes += item.encodedBytes ?? 256;
		}
		return bytes;
	};

	const syncReservedBytes = () => {
		queue.setReservedBytes(inFlightBytes + retryBytes);
	};

	// One abort + one timer per flush. Ref the timer only when flush/close/shutdown
	// is waiting; background ticks must not pin the process. Connect timeout lives
	// in defaultIngestFetch (TCP), not here.
	const setFlushDeadline = (timeoutMs: number, holdProcess = false) => {
		const nextDeadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
		if (holdProcess) flushHoldsProcess = true;
		const shouldReplace = !flushAbort || nextDeadline < flushDeadlineMs;
		if (!shouldReplace && !holdProcess) return;
		if (shouldReplace) {
			flushDeadlineMs = nextDeadline;
			if (!flushAbort) flushAbort = new AbortController();
		}
		if (flushAbortTimer) clearTimeout(flushAbortTimer);
		if (!Number.isFinite(flushDeadlineMs)) {
			flushAbortTimer = undefined;
			return;
		}
		// Re-arm even when the deadline does not move: shutdown/awaited flush
		// must not inherit an unref'd timer from a background tick.
		flushAbortTimer = setTimeout(
			() => flushAbort?.abort(),
			Math.max(0, flushDeadlineMs - Date.now()),
		);
		if (!flushHoldsProcess) flushAbortTimer.unref?.();
	};

	const clearFlushDeadline = () => {
		if (flushAbortTimer) clearTimeout(flushAbortTimer);
		flushAbortTimer = undefined;
		flushAbort = undefined;
		flushDeadlineMs = 0;
		flushHoldsProcess = false;
	};

	const schedule = () => {
		if (timer || startTimer || !enabled || closed || shuttingDown) return;
		const armInterval = () => {
			if (closed || shuttingDown || timer) return;
			timer = setInterval(() => {
				void kickBackgroundFlush();
			}, flushIntervalMs);
			timer.unref?.();
		};
		// Let a deploy announce finish so a short-lived process can beforeExit.
		const delay = flushIntervalMs >= requestTimeoutMs ? requestTimeoutMs + 250 : flushIntervalMs;
		startTimer = setTimeout(() => {
			startTimer = undefined;
			void kickBackgroundFlush();
			armInterval();
		}, delay);
		startTimer.unref?.();
	};

	const stopTimer = () => {
		if (startTimer) {
			clearTimeout(startTimer);
			startTimer = undefined;
		}
		if (!timer) return;
		clearInterval(timer);
		timer = undefined;
	};

	const prepareSummary = async (item: Extract<QueuedEvent, { kind: 'summary' }>) => {
		if (!options.prepareSummary || item.rawFrames.length === 0) return item.summary;
		try {
			const resolved = await options.prepareSummary(item.rawFrames);
			return { ...item.summary, ...resolved };
		} catch {
			return item.summary;
		}
	};

	const whenAborted = (signal: AbortSignal) =>
		new Promise<never>((_, reject) => {
			const abort = () => reject(signal.reason ?? new Error('aborted'));
			signal.addEventListener('abort', abort, { once: true });
			if (signal.aborted) abort();
		});

	const performFlush = async (): Promise<void> => {
		options.beforeFlush?.();
		const controller = flushAbort ?? new AbortController();

		try {
			while (queue.size() > 0 || retryBatch) {
				if (controller.signal.aborted) break;

				const replaying = retryBatch !== null;
				const batch = retryBatch?.items ?? queue.drain(batchSize, maxBatchBytes);
				const idempotencyKey = retryBatch?.idempotencyKey ?? crypto.randomUUID();
				const retryCreatedAt = retryBatch?.createdAt ?? Date.now();
				const retryReplays = retryBatch?.replays ?? 0;
				retryBatch = null;
				retryBytes = 0;
				inFlightBytes = estimateItemsBytes(batch);
				syncReservedBytes();
				if (batch.length === 0) break;
				if (replaying) batchReplays++;

				const events: IngestEvent[] = [];
				const summaries: IngestSummary[] = [];
				for (const item of batch) {
					if (controller.signal.aborted) break;
					if (item.kind === 'summary') {
						try {
							summaries.push(
								await Promise.race([prepareSummary(item), whenAborted(controller.signal)]),
							);
						} catch {
							if (controller.signal.aborted) break;
							summaries.push(item.summary);
						}
						continue;
					}
					if (options.prepareEvent && item.rawFrames.length > 0) {
						try {
							events.push(
								await Promise.race([
									options.prepareEvent({
										event: item.event,
										rawFrames: item.rawFrames,
									}),
									whenAborted(controller.signal),
								]),
							);
						} catch {
							if (controller.signal.aborted) break;
							events.push(item.event);
						}
					} else {
						events.push(item.event);
					}
				}

				const retainOrDrop = (nextReplays: number, createdAt: number) => {
					inFlightBytes = 0;
					if (
						nextReplays >= DEFAULTS.maxBatchReplays ||
						Date.now() - createdAt >= DEFAULTS.maxRetryBatchAgeMs
					) {
						batchesDropped++;
						retryBatch = null;
						retryBytes = 0;
					} else {
						retryBatch = { items: batch, idempotencyKey, createdAt, replays: nextReplays };
						retryBytes = estimateItemsBytes(batch);
					}
					syncReservedBytes();
				};

				if (controller.signal.aborted) {
					retainOrDrop((replaying ? retryReplays : 0) + 1, replaying ? retryCreatedAt : Date.now());
					break;
				}

				const result = await sendBatch({
					ingestUrl: options.ingestUrl,
					projectApiKey: options.projectApiKey,
					events,
					summaries,
					idempotencyKey,
					sdkVersion: options.sdkVersion,
					sdkName: options.sdkName,
					scrubPii: options.scrubPii,
					redactKeys: options.redactKeys,
					gzipThresholdBytes,
					gzipLevel: GZIP_LEVEL,
					maxRetries: shuttingDown ? 0 : maxRetries,
					fetch: fetchFn,
					signal: controller.signal,
					onEncodedBytes: (bytes) => {
						inFlightBytes = estimateItemsBytes(batch) + bytes;
						syncReservedBytes();
					},
				});
				sendAttempts += result.attempts;
				sendRetries += result.retries;
				networkErrors += result.networkErrors;
				rateLimitedResponses += result.rateLimitedResponses;
				serverErrorResponses += result.serverErrorResponses;
				if (result.aborted) flushTimeouts++;
				if (result.outcome === 'ok') {
					batchesSucceeded++;
					const eventBurstKeys: (string | undefined)[] = [];
					const summaryBurstKeys: (string | undefined)[] = [];
					for (const item of batch) {
						if (item.kind === 'event') eventBurstKeys.push(item.burstKey);
						else summaryBurstKeys.push(item.burstKey);
					}
					options.onGroupingRefs?.({
						eventBurstKeys,
						summaryBurstKeys,
						eventGroupingRefs: result.eventGroupingRefs,
						summaryGroupingRefs: result.summaryGroupingRefs,
					});
				} else {
					lastFailureKind = result.failureKind;
					lastFailureStatusCode = result.statusCode;
					if (result.outcome === 'dropped') batchesDropped++;
					else batchesFailed++;
				}

				if (result.outcome === 'failed') {
					retainOrDrop(
						result.aborted ? (replaying ? retryReplays : 0) + 1 : replaying ? retryReplays + 1 : 0,
						replaying ? retryCreatedAt : Date.now(),
					);
					break;
				}
				inFlightBytes = 0;
				syncReservedBytes();
			}
		} finally {
			clearFlushDeadline();
			if (queue.size() === 0 && !retryBatch) stopTimer();
		}
	};

	const startFlushWorker = (): Promise<void> => {
		if (flushing) return flushing;
		flushesStarted++;
		let settle!: (work: Promise<void>) => void;
		const activeFlush = new Promise<void>((resolve, reject) => {
			settle = (work) => {
				void work.then(resolve, reject);
			};
		});
		flushing = activeFlush;
		settle(performFlush());
		void activeFlush.finally(() => {
			if (flushing === activeFlush) flushing = undefined;
		});
		return activeFlush;
	};

	const kickBackgroundFlush = () => {
		if (!enabled || closed || shuttingDown) return;
		setFlushDeadline(requestTimeoutMs, false);
		if (flushing) return;
		startFlushWorker();
	};

	const flush = async (timeoutMs = 10_000): Promise<void> => {
		if (!enabled || closed) {
			queue.clear();
			retryBatch = null;
			return;
		}
		// Bun skips unref'd timers when they are the only pending handles; awaited flush would hang.
		setFlushDeadline(timeoutMs, true);
		if (flushing) {
			flushesJoined++;
			return flushing;
		}
		await startFlushWorker();
	};

	const enqueue: Transport['enqueue'] = (
		event,
		priority = 'first',
		rawFrames = [],
		encodedBytes,
		burstKey,
	) => {
		if (!enabled || closed) return;
		queue.enqueue({ kind: 'event', event, priority, rawFrames, encodedBytes, burstKey });
		schedule();
		if (queue.size() >= batchSize) kickBackgroundFlush();
	};

	const enqueueSummary: Transport['enqueueSummary'] = (summary, rawFrames = [], burstKey) => {
		if (!enabled || closed) return;
		queue.enqueue({ kind: 'summary', summary, priority: 'summary', rawFrames, burstKey });
		schedule();
		if (queue.size() >= batchSize) kickBackgroundFlush();
	};

	const dropRemainingOnExit = () => {
		const remaining = queue.size() + (retryBatch?.items.length ?? 0);
		if (remaining === 0) return;
		queue.clear();
		retryBatch = null;
		retryBytes = 0;
		inFlightBytes = 0;
		syncReservedBytes();
		console.error(
			`[rasputin] Dropped ${remaining} telemetry event${remaining === 1 ? '' : 's'} on exit because ingest did not accept them in time.`,
		);
	};

	const onBeforeExit = () => {
		if (closed || shuttingDown) return;
		if (queue.size() === 0 && !retryBatch && !flushing) return;
		shuttingDown = true;
		stopTimer();
		options.beforeFlush?.();
		void flush(DEFAULTS.shutdownFlushMs)
			.catch(() => {})
			.finally(dropRemainingOnExit);
	};

	const onSignal = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		stopTimer();
		options.beforeFlush?.();
		await flush(DEFAULTS.shutdownFlushMs).catch(() => {});
	};

	const unregisterSignals =
		enabled && (options.installSignalHandlers ?? DEFAULTS.installSignalHandlers)
			? registerProcessShutdownHooks({
					onBeforeExit,
					onSignal,
					dropRemaining: dropRemainingOnExit,
				})
			: () => {};

	const close = async () => {
		stopTimer();
		unregisterSignals();
		shuttingDown = true;
		// Flush before closed=true — otherwise flush no-ops and drops the queue.
		await flush(DEFAULTS.shutdownFlushMs).catch(() => {});
		closed = true;
		dropRemainingOnExit();
		queue.clear();
		retryBatch = null;
	};

	return {
		enqueue,
		enqueueSummary,
		flush,
		close,
		size: () => queue.size() + (retryBatch?.items.length ?? 0),
		getStats: () => {
			const queueStats = queue.getStats();
			return {
				...queueStats,
				queued: queueStats.queued + (retryBatch?.items.length ?? 0),
				flushesStarted,
				flushesJoined,
				sendAttempts,
				sendRetries,
				batchReplays,
				batchesSucceeded,
				batchesDropped,
				batchesFailed,
				flushTimeouts,
				networkErrors,
				rateLimitedResponses,
				serverErrorResponses,
				lastFailureKind,
				lastFailureStatusCode,
			};
		},
	};
};
