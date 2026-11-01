import { framesToStackFrames, MAX_STACK_FRAMES } from '../create-ingest-event/create-ingest-event';
import type { RasputinEnvironment } from '../environment';
import type { RawFrame } from '../parse-stack/raw-frame';
import { computeBurstKey } from './compute-burst-key';
import type {
	CreateSuppressionOptions,
	IngestSummary,
	PrepareSummaryFrames,
	SummaryIdentity,
	SuppressionDecideInput,
	SuppressionDecideResult,
} from './suppression-types';

const DEFAULTS = {
	windowMs: 60_000,
	capPerWindow: 5,
	maxBurstBuckets: 1_000,
	maxPendingSummaries: 1_000,
} as const;

type BurstBucket = {
	sentInWindow: number;
	suppressed: number;
	windowStart: number;
	lastRelease: string;
	lastRoute: string | null;
	lastMethod: string | null;
	lastEnvironment: RasputinEnvironment;
	identity: SummaryIdentity;
	captureRawFrames: RawFrame[];
	burstKey: string;
};

type SummaryDraft = {
	count: number;
	windowStart: number;
	windowEndMs: number;
	lastRelease: string;
	lastRoute: string | null;
	lastMethod: string | null;
	lastEnvironment: RasputinEnvironment;
	identity: SummaryIdentity;
	captureRawFrames: RawFrame[];
	burstKey: string;
};

const sameDim = (a: string | null | undefined, b: string | null | undefined) =>
	(a ?? null) === (b ?? null);

const captureIdentity = (input: SuppressionDecideInput): SummaryIdentity => ({
	type: input.errorType,
	message: input.message,
	stack_frames: framesToStackFrames(input.frames),
	origin: input.origin,
	...(input.code !== undefined ? { code: input.code } : {}),
	resolution: 'none',
});

/**
 * Local burst suppression (network protection). Burst buckets are finer than
 * server groups: route, method, and parameterized message are part of the key.
 */
export const createSuppression = (options: CreateSuppressionOptions = {}) => {
	const windowMs = options.windowMs ?? DEFAULTS.windowMs;
	const capPerWindow = options.capPerWindow ?? DEFAULTS.capPerWindow;
	const maxBurstBuckets = options.maxBurstBuckets ?? DEFAULTS.maxBurstBuckets;
	const maxPendingSummaries = options.maxPendingSummaries ?? DEFAULTS.maxPendingSummaries;

	const burstBuckets = new Map<string, BurstBucket>();
	const pending: SummaryDraft[] = [];

	const pushPending = (draft: SummaryDraft) => {
		pending.push(draft);
		if (pending.length > maxPendingSummaries)
			pending.splice(0, pending.length - maxPendingSummaries);
	};

	const touch = (burstKey: string, bucket: BurstBucket) => {
		burstBuckets.delete(burstKey);
		burstBuckets.set(burstKey, bucket);
	};

	/** Eviction must emit pending summaries — otherwise suppressed counts vanish with the bucket. */
	const evictIfNeeded = () => {
		while (burstBuckets.size > maxBurstBuckets) {
			const oldest = burstBuckets.keys().next().value;
			if (oldest === undefined) break;
			const bucket = burstBuckets.get(oldest);
			if (bucket && bucket.suppressed > 0) {
				pushPending(toDraft(bucket, Date.now()));
			}
			burstBuckets.delete(oldest);
		}
	};

	const toDraft = (bucket: BurstBucket, windowEndMs: number): SummaryDraft => ({
		count: bucket.suppressed,
		windowStart: bucket.windowStart,
		windowEndMs,
		lastRelease: bucket.lastRelease,
		lastRoute: bucket.lastRoute,
		lastMethod: bucket.lastMethod,
		lastEnvironment: bucket.lastEnvironment,
		identity: bucket.identity,
		captureRawFrames: bucket.captureRawFrames,
		burstKey: bucket.burstKey,
	});

	const toSummary = (draft: SummaryDraft, identity: SummaryIdentity): IngestSummary => ({
		count: draft.count,
		window_start: new Date(draft.windowStart).toISOString(),
		window_end: new Date(draft.windowEndMs).toISOString(),
		release: draft.lastRelease,
		environment: draft.lastEnvironment,
		...identity,
		...(draft.lastRoute || draft.lastMethod
			? { request: { route: draft.lastRoute, method: draft.lastMethod } }
			: {}),
	});

	const flushSuppressed = (bucket: BurstBucket, windowEndMs: number) => {
		if (bucket.suppressed <= 0) return;
		pushPending(toDraft(bucket, windowEndMs));
		bucket.suppressed = 0;
	};

	const decide = (input: SuppressionDecideInput): SuppressionDecideResult => {
		const now = input.now ?? Date.now();
		const identity = captureIdentity(input);
		const captureRawFrames = (input.rawFrames ?? []).slice(0, MAX_STACK_FRAMES);
		const burstKey = computeBurstKey(
			input.errorType,
			input.message,
			input.code,
			input.frames,
			input.route,
			input.method,
		);
		const release = input.release;
		const route = input.route ?? null;
		const method = input.method ?? null;

		let bucket = burstBuckets.get(burstKey);
		if (!bucket) {
			bucket = {
				sentInWindow: 1,
				suppressed: 0,
				windowStart: now,
				lastRelease: release,
				lastRoute: route,
				lastMethod: method,
				lastEnvironment: input.environment,
				identity,
				captureRawFrames,
				burstKey,
			};
			burstBuckets.set(burstKey, bucket);
			evictIfNeeded();
			return { action: 'send', priority: 'first' };
		}

		touch(burstKey, bucket);

		const dimensionChanged =
			!sameDim(release, bucket.lastRelease) ||
			!sameDim(route, bucket.lastRoute) ||
			bucket.lastEnvironment !== input.environment;

		const windowExpired = now - bucket.windowStart >= windowMs;

		if (dimensionChanged || windowExpired) {
			flushSuppressed(bucket, now);
			bucket.sentInWindow = 1;
			bucket.windowStart = now;
			bucket.lastRelease = release;
			bucket.lastRoute = route;
			bucket.lastMethod = method;
			bucket.lastEnvironment = input.environment;
			bucket.identity = identity;
			bucket.captureRawFrames = captureRawFrames;
			return { action: 'send', priority: 'first' };
		}

		if (bucket.sentInWindow < capPerWindow) {
			bucket.sentInWindow += 1;
			bucket.lastRelease = release;
			bucket.lastRoute = route;
			bucket.lastMethod = method;
			bucket.lastEnvironment = input.environment;
			return { action: 'send', priority: 'repeat' };
		}

		bucket.suppressed += 1;
		return { action: 'suppress' };
	};

	/**
	 * Drain pending + open-window suppressed counts without remapping frames.
	 * Transport resolves source maps at send so summaries share the exemplar path.
	 */
	const drainSummaries = (
		now = Date.now(),
	): { summary: IngestSummary; rawFrames: RawFrame[]; burstKey: string }[] => {
		const drafts = pending.splice(0, pending.length);
		for (const bucket of burstBuckets.values()) {
			if (bucket.suppressed > 0) {
				drafts.push(toDraft(bucket, now));
				bucket.suppressed = 0;
			}
		}

		return drafts.map((draft) => ({
			summary: toSummary(draft, draft.identity),
			rawFrames: draft.captureRawFrames,
			burstKey: draft.burstKey,
		}));
	};

	/**
	 * Drain pending + open-window suppressed counts.
	 * `prepareSummary` re-resolves capture-time raw frames so stack_frames
	 * match flush-time exemplars after source maps.
	 */
	const takeSummaries = async (
		now = Date.now(),
		prepareSummary?: PrepareSummaryFrames,
	): Promise<IngestSummary[]> => {
		const drafts = drainSummaries(now);

		if (!prepareSummary) return drafts.map((draft) => draft.summary);

		const out: IngestSummary[] = [];
		for (const draft of drafts) {
			if (draft.rawFrames.length === 0) {
				out.push(draft.summary);
				continue;
			}

			try {
				const resolved = await prepareSummary(draft.rawFrames);
				out.push({ ...draft.summary, ...resolved });
			} catch {
				out.push(draft.summary);
			}
		}
		return out;
	};

	return {
		decide,
		drainSummaries,
		takeSummaries,
		/** Test helper — number of active burst buckets. */
		size: () => burstBuckets.size,
	};
};
