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
			encodedBytes?: number;
			burstKey?: string;
	  }
	| {
			kind: 'summary';
			summary: IngestSummary;
			priority: 'summary';
			/** Same capture-time frames as the exemplar — remapped at send. */
			rawFrames: RawFrame[];
			encodedBytes?: number;
			burstKey?: string;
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
	/** Events waiting to be sent right now. */
	queued: number;
	/** Events accepted into the queue since this process started. */
	enqueued: number;
	/** Events refused because the queue was already full. */
	droppedIncoming: number;
	/** Events removed from the queue to make room for newer ones. */
	droppedQueued: number;
	/** `droppedIncoming` plus `droppedQueued`. */
	droppedTotal: number;
	/** Flushes that actually started sending. */
	flushesStarted: number;
	/** Flush calls that waited on a send already in progress. */
	flushesJoined: number;
	/** HTTP requests to the ingest API, including retries. */
	sendAttempts: number;
	/** Extra HTTP attempts after the first try of a batch. */
	sendRetries: number;
	/** Failed batches sent again on a later flush. */
	batchReplays: number;
	/** Batches the API accepted. */
	batchesSucceeded: number;
	/** Batches given up after a response that should not be retried. */
	batchesDropped: number;
	/** Batches that failed and are waiting to be tried again. */
	batchesFailed: number;
	/** Flushes that stopped because they ran out of time. */
	flushTimeouts: number;
	/** Sends that failed before getting an HTTP response. */
	networkErrors: number;
	/** HTTP 429 responses. */
	rateLimitedResponses: number;
	/** HTTP 5xx responses. */
	serverErrorResponses: number;
	/**
	 * Why the most recent send failed, without URLs or error text.
	 * `null` if nothing has failed yet.
	 */
	lastFailureKind:
		| 'aborted'
		| 'network_error'
		| 'rate_limited'
		| 'server_error'
		| 'non_retryable_http'
		| null;
	/** Status code from that failure, when the API responded. */
	lastFailureStatusCode: number | null;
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
	/** How long a background flush may run. Default 20s so classify can finish. */
	requestTimeoutMs?: number;
	fetch?: TransportFetch;
	/**
	 * Install SIGINT / SIGTERM / beforeExit flush hooks and briefly hold
	 * `process.exit` so queued events can drain. Default true. Disable when the
	 * host owns process shutdown.
	 */
	installSignalHandlers?: boolean;
	/** Rewrite events before send (e.g. source-map resolve + re-normalize). */
	prepareEvent?: PrepareQueuedEvent;
	/** Rewrite summary stacks with the same resolver as events. */
	prepareSummary?: PrepareSummaryFrames;
	sdkVersion?: string;
	sdkName?: string;
	/** When false, ingest skips PII redaction. Secrets are still redacted. Default true. */
	scrubPii?: boolean;
	/** Extra property names to redact at ingest. Omitted from the wire when empty. */
	redactKeys?: string[];
	/** Drain pending work (burst summaries) immediately before a flush or timer tick. */
	beforeFlush?: () => void;
	/** Hard cap on queued JSON bytes. Default 8 MiB. */
	maxQueueBytes?: number;
	onGroupingRefs?: (input: {
		eventBurstKeys: (string | undefined)[];
		summaryBurstKeys: (string | undefined)[];
		eventGroupingRefs: (string | null)[];
		summaryGroupingRefs: (string | null)[];
	}) => void;
};

export type Transport = {
	enqueue: (
		event: IngestEvent,
		priority?: 'first' | 'repeat',
		rawFrames?: RawFrame[],
		encodedBytes?: number,
		burstKey?: string,
	) => void;
	enqueueSummary: (summary: IngestSummary, rawFrames?: RawFrame[], burstKey?: string) => void;
	flush: (timeoutMs?: number) => Promise<void>;
	close: () => Promise<void>;
	/** Number of events waiting in the bounded queue or a failed batch awaiting replay. */
	size: () => number;
	getStats: () => TransportStats;
};
