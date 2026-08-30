import type { IngestEvent } from '../create-ingest-event/create-ingest-event-types';
import type { IngestSummary } from '../suppression/suppression-types';
import { sendBatch } from './send-batch';
import { createQueue } from './transport-queue';
import type { CreateTransportOptions, QueuedEvent, Transport } from './transport-types';

const DEFAULTS = {
	enabled: true,
	maxQueueSize: 500,
	batchSize: 30,
	flushIntervalMs: 5_000,
	gzipThresholdBytes: 10 * 1024,
	maxRetries: 5,
	installSignalHandlers: true,
} as const;

// Bun's Process.off override only lists "memoryPressure".
const removeProcessListener = process.off.bind(process) as unknown as (
	event: string | symbol,
	listener: (...args: never[]) => void,
) => void;

const holdProcessExitUntil = (done: Promise<void>) => {
	const nativeExit = process.exit.bind(process);
	let heldCode: number | string | null | undefined;

	const restore = () => {
		process.exit = nativeExit;
		if (heldCode !== undefined) nativeExit(heldCode);
	};

	// Host SIGTERM handlers call process.exit immediately; delay until flush finishes.
	const holdExit: typeof process.exit = ((code?: number | string | null) => {
		heldCode = code ?? 0;
	}) as typeof process.exit;
	process.exit = holdExit;

	void done.finally(restore);
};

export const createTransport = (options: CreateTransportOptions): Transport => {
	const enabled = options.enabled ?? DEFAULTS.enabled;
	const batchSize = options.batchSize ?? DEFAULTS.batchSize;
	const flushIntervalMs = options.flushIntervalMs ?? DEFAULTS.flushIntervalMs;
	const gzipThresholdBytes = options.gzipThresholdBytes ?? DEFAULTS.gzipThresholdBytes;
	const maxRetries = options.maxRetries ?? DEFAULTS.maxRetries;
	const fetchFn = options.fetch ?? globalThis.fetch;
	const queue = createQueue(options.maxQueueSize ?? DEFAULTS.maxQueueSize);

	let timer: ReturnType<typeof setInterval> | undefined;
	let flushing: Promise<void> | undefined;
	let closed = false;
	let shuttingDown = false;
	let retryBatch: { items: QueuedEvent[]; idempotencyKey: string } | null = null;

	const schedule = () => {
		if (timer || !enabled || closed) return;
		timer = setInterval(() => {
			void flush();
		}, flushIntervalMs);
		timer.unref?.();
	};

	const stopTimer = () => {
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

	const flush = async (timeoutMs = 10_000): Promise<void> => {
		if (!enabled || closed) {
			queue.clear();
			retryBatch = null;
			return;
		}
		if (flushing) return flushing;

		flushing = (async () => {
			const controller = new AbortController();
			const timeout = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

			try {
				while (queue.size() > 0 || retryBatch) {
					if (controller.signal.aborted) break;

					const batch = retryBatch?.items ?? queue.drain(batchSize);
					const idempotencyKey = retryBatch?.idempotencyKey ?? crypto.randomUUID();
					retryBatch = null;
					if (batch.length === 0) break;

					const events: IngestEvent[] = [];
					const summaries: IngestSummary[] = [];
					for (const item of batch) {
						if (item.kind === 'summary') {
							summaries.push(await prepareSummary(item));
							continue;
						}
						if (options.prepareEvent && item.rawFrames.length > 0) {
							try {
								events.push(
									await options.prepareEvent({
										event: item.event,
										rawFrames: item.rawFrames,
									}),
								);
							} catch {
								events.push(item.event);
							}
						} else {
							events.push(item.event);
						}
					}

					const result = await sendBatch({
						ingestUrl: options.ingestUrl,
						projectApiKey: options.projectApiKey,
						events,
						summaries,
						idempotencyKey,
						sdkVersion: options.sdkVersion,
						sdkName: options.sdkName,
						gzipThresholdBytes,
						maxRetries,
						fetch: fetchFn,
						signal: controller.signal,
					});

					if (result === 'failed') {
						// Same key on replay — server claimed it if the first POST committed.
						retryBatch = { items: batch, idempotencyKey };
						break;
					}
				}
			} finally {
				if (timeout) clearTimeout(timeout);
				if (queue.size() === 0 && !retryBatch) stopTimer();
				flushing = undefined;
			}
		})();

		return flushing;
	};

	const enqueue: Transport['enqueue'] = (event, priority = 'first', rawFrames = []) => {
		if (!enabled || closed) return;
		queue.enqueue({ kind: 'event', event, priority, rawFrames });
		schedule();
		if (queue.size() >= batchSize) void flush();
	};

	const enqueueSummary: Transport['enqueueSummary'] = (summary, rawFrames = []) => {
		if (!enabled || closed) return;
		queue.enqueue({ kind: 'summary', summary, priority: 'summary', rawFrames });
		schedule();
		if (queue.size() >= batchSize) void flush();
	};

	const onBeforeExit = () => {
		if (closed || shuttingDown) return;
		if (queue.size() === 0 && !retryBatch && !flushing) return;
		void flush(2_000).catch(() => {});
	};

	const onSignal = () => {
		if (shuttingDown) return;
		shuttingDown = true;
		stopTimer();
		// Hold process.exit so the host deploy bounce cannot drop this batch.
		holdProcessExitUntil(flush(2_000).catch(() => {}));
	};

	if (enabled && (options.installSignalHandlers ?? DEFAULTS.installSignalHandlers)) {
		process.on('beforeExit', onBeforeExit);
		process.on('SIGTERM', onSignal);
		process.on('SIGINT', onSignal);
	}

	const close = async () => {
		stopTimer();
		removeProcessListener('beforeExit', onBeforeExit);
		removeProcessListener('SIGTERM', onSignal);
		removeProcessListener('SIGINT', onSignal);
		// Flush before closed=true — otherwise flush no-ops and drops the queue.
		await flush(2_000);
		closed = true;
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
			};
		},
	};
};
