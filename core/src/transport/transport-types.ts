import type { IngestEvent } from '../create-ingest-event/create-ingest-event-types';
import type { RawFrame } from '../parse-stack/raw-frame';
import type { IngestSummary, PrepareSummaryFrames } from '../suppression/suppression-types';

/**
 * Drop order when the queue is full: repeat exemplars first, then summaries,
 * protect first-sighting last. Summaries carry tens of thousands of counts in
 * a few hundred bytes — dropping them loses more signal than a repeat exemplar.
 */
export type TransportPriority = 'first' | 'repeat' | 'summary';

export type QueuedEvent =
	| {
			kind: 'event';
			event: IngestEvent;
			priority: 'first' | 'repeat';
			/** Generated frames for flush-time source-map resolution. */
			rawFrames: RawFrame[];
	  }
	| {
			kind: 'summary';
			summary: IngestSummary;
			priority: 'summary';
			/** Same capture-time frames as the exemplar — remapped at send. */
			rawFrames: RawFrame[];
	  };

export type TransportFetch = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

type PrepareQueuedEvent = (item: {
	event: IngestEvent;
	rawFrames: RawFrame[];
}) => Promise<IngestEvent>;

export type TransportStats = {
	queued: number;
	enqueued: number;
	droppedIncoming: number;
	droppedQueued: number;
	droppedTotal: number;
};

export type CreateTransportOptions = {
	/** Real API ingest URL — `POST /ingest` (apps/api post-ingest.handler). */
	ingestUrl: string;
	projectApiKey: string;
	/** When false, enqueue/flush are no-ops. Default true. */
	enabled?: boolean;
	maxQueueSize?: number;
	batchSize?: number;
	flushIntervalMs?: number;
	gzipThresholdBytes?: number;
	maxRetries?: number;
	fetch?: TransportFetch;
	/** Disable process signal / beforeExit hooks (tests). Default true. */
	installSignalHandlers?: boolean;
	/** Rewrite events before send (e.g. source-map resolve + re-normalize). */
	prepareEvent?: PrepareQueuedEvent;
	/** Rewrite summary stacks with the same resolver as events. */
	prepareSummary?: PrepareSummaryFrames;
	sdkVersion?: string;
	sdkName?: string;
};

export type Transport = {
	enqueue: (event: IngestEvent, priority?: 'first' | 'repeat', rawFrames?: RawFrame[]) => void;
	enqueueSummary: (summary: IngestSummary, rawFrames?: RawFrame[]) => void;
	flush: (timeoutMs?: number) => Promise<void>;
	close: () => Promise<void>;
	/** Number of events waiting in the bounded queue or a failed batch awaiting replay. */
	size: () => number;
	getStats: () => TransportStats;
};
