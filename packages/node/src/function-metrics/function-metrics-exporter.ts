import type { TransportFetch } from '@rasputin-ai/core';
import {
	type EncodedFunctionMetricsUpload,
	encodeFunctionMetricsUploads,
} from './encode-function-metrics-upload';
import type { FunctionMetricsCollector } from './function-metrics-collector';
import { sendFunctionMetricsBatch } from './send-function-metrics-batch';

export type FunctionMetricsExporter = {
	flush: (timeoutMs?: number) => Promise<void>;
	close: () => Promise<void>;
};

export type FunctionMetricsExporterStats = {
	sent: number;
	dropped: number;
	halted: boolean;
};

type QueuedUpload = {
	upload: EncodedFunctionMetricsUpload;
	attempt: number;
};

const MAX_QUEUE_ITEMS = 32;
const MAX_QUEUE_BYTES = 4 * 1024 * 1024;
const DEFAULT_SCHEDULE_MS = 60_000;
const FLUSH_MS = 10_000;
const SHUTDOWN_FLUSH_MS = 2_000;
const MAX_ATTEMPTS = 8;

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (ms <= 0 || signal.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(finish, ms);
		timer.unref?.();
		const onAbort = () => {
			clearTimeout(timer);
			finish();
		};
		function finish() {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}
		signal.addEventListener('abort', onAbort);
		if (signal.aborted) onAbort();
	});

export const createFunctionMetricsExporter = (input: {
	collector: FunctionMetricsCollector;
	url: string;
	ingestToken: string;
	fetch: TransportFetch;
	nowMs?: () => number;
	random?: () => number;
	scheduleMs?: number;
}): FunctionMetricsExporter & { getStats: () => FunctionMetricsExporterStats } => {
	const nowMs = input.nowMs ?? Date.now;
	const random = input.random ?? Math.random;
	const scheduleMs = input.scheduleMs ?? DEFAULT_SCHEDULE_MS;
	const queue: QueuedUpload[] = [];
	let queueBytes = 0;
	let queueDrops = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	let halted = false;
	let stopped = false;
	let workAbort: AbortController | undefined;
	let work: Promise<void> | undefined;
	let sent = 0;
	let dropped = 0;
	let warnedHalt: number | null = null;

	const dropOldest = () => {
		const oldest = queue.shift();
		if (!oldest) return;
		queueBytes -= oldest.upload.decodedBytes.byteLength;
		if (queueBytes < 0) queueBytes = 0;
		queueDrops += 1;
		dropped += 1;
	};

	const enqueue = (upload: EncodedFunctionMetricsUpload) => {
		queue.push({ upload, attempt: 0 });
		queueBytes += upload.decodedBytes.byteLength;
		while (queue.length > MAX_QUEUE_ITEMS || queueBytes > MAX_QUEUE_BYTES) dropOldest();
	};

	const drainAndEnqueue = async (flushAll: boolean) => {
		if (halted || stopped) return;
		const batches = input.collector.drain({ flushAll });
		if (batches.length === 0) return;
		const encoded = await encodeFunctionMetricsUploads(batches, {
			nowMs: nowMs(),
			queueDrops,
		});
		if (encoded.length === 0 || halted || stopped) return;
		queueDrops = 0;
		for (const upload of encoded) enqueue(upload);
	};

	const warnHalt = (status: number | null) => {
		if (warnedHalt === status) return;
		warnedHalt = status;
		if (status === 401 || status === 403) {
			console.warn('[rasputin] function metrics export stopped: authentication failed');
			return;
		}
		if (status === 404) {
			console.warn('[rasputin] function metrics export stopped: ingest route is unavailable');
		}
	};

	const pump = async (signal: AbortSignal) => {
		while (queue.length > 0 && !halted && !stopped && !signal.aborted) {
			const item = queue[0];
			if (!item) return;
			if (item.upload.expiresAtMs <= nowMs()) {
				queue.shift();
				queueBytes -= item.upload.decodedBytes.byteLength;
				dropped += 1;
				continue;
			}
			if (item.attempt >= MAX_ATTEMPTS) {
				queue.shift();
				queueBytes -= item.upload.decodedBytes.byteLength;
				dropped += 1;
				continue;
			}

			const result = await sendFunctionMetricsBatch({
				url: input.url,
				ingestToken: input.ingestToken,
				upload: item.upload,
				fetch: input.fetch,
				signal,
				attempt: item.attempt,
				random,
				nowMs,
			});

			if (result.outcome === 'aborted') return;
			if (result.outcome === 'ok') {
				queue.shift();
				queueBytes -= item.upload.decodedBytes.byteLength;
				sent += 1;
				continue;
			}
			if (result.outcome === 'terminal') {
				queue.shift();
				queueBytes -= item.upload.decodedBytes.byteLength;
				dropped += 1;
				if (result.halt) {
					halted = true;
					warnHalt(result.status);
				}
				continue;
			}

			item.attempt += 1;
			await sleep(result.waitMs, signal);
		}
	};

	const abortCurrent = () => {
		workAbort?.abort();
	};

	const raceUntilAborted = async (running: Promise<void>, signal: AbortSignal) => {
		if (signal.aborted) return;
		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				signal.removeEventListener('abort', finish);
				resolve();
			};
			signal.addEventListener('abort', finish);
			if (signal.aborted) {
				finish();
				return;
			}
			void running.then(finish, finish);
		});
	};

	const runWork = async (signal: AbortSignal, task: (signal: AbortSignal) => Promise<void>) => {
		const onAbort = () => abortCurrent();
		signal.addEventListener('abort', onAbort);
		if (signal.aborted) abortCurrent();
		try {
			while (work) {
				const previous = work;
				await raceUntilAborted(previous, signal);
				if (signal.aborted || halted) return;
				if (work === previous) return;
			}
			if (halted) return;

			const inner = new AbortController();
			workAbort = inner;
			if (signal.aborted) {
				workAbort = undefined;
				return;
			}

			const running = task(inner.signal).finally(() => {
				if (workAbort === inner) workAbort = undefined;
				if (work === running) work = undefined;
			});
			work = running;
			await raceUntilAborted(running, signal);
		} finally {
			signal.removeEventListener('abort', onAbort);
		}
	};

	const tick = async () => {
		if (closed || halted) return;
		try {
			await runWork(new AbortController().signal, async (signal) => {
				if (closed || halted) return;
				await drainAndEnqueue(false);
				await pump(signal);
			});
		} catch {
			// Export failures must not become application failures.
		}
		if (!closed && !halted) arm();
	};

	const arm = () => {
		if (closed || halted) return;
		const delay = Math.max(1_000, Math.floor(scheduleMs * (0.85 + random() * 0.3)));
		timer = setTimeout(() => {
			void tick();
		}, delay);
		timer.unref?.();
	};

	arm();

	const flush = async (timeoutMs?: number) => {
		if (closed || halted) return;
		const abort = new AbortController();
		const budget = timeoutMs ?? FLUSH_MS;
		// Keep the deadline ref'd: unref + unref'd ingest sockets is Node exit 13 / Bun hang.
		const timeout = setTimeout(() => abort.abort(), Math.max(0, budget));
		try {
			await runWork(abort.signal, async (signal) => {
				if (closed || halted) return;
				await drainAndEnqueue(true);
				await pump(signal);
			});
		} catch {
			// Flush is best-effort.
		} finally {
			clearTimeout(timeout);
		}
	};

	return {
		flush,
		close: async () => {
			if (closed) return;
			closed = true;
			if (timer) clearTimeout(timer);
			timer = undefined;
			const abort = new AbortController();
			const timeout = setTimeout(() => abort.abort(), SHUTDOWN_FLUSH_MS);
			abortCurrent();
			try {
				await runWork(abort.signal, async (signal) => {
					input.collector.seal();
					await drainAndEnqueue(false);
					await pump(signal);
				});
			} catch {
				// Shutdown flush is best-effort.
			} finally {
				clearTimeout(timeout);
				stopped = true;
				input.collector.seal();
				queue.length = 0;
				queueBytes = 0;
			}
		},
		getStats: () => ({ sent, dropped, halted }),
	};
};
