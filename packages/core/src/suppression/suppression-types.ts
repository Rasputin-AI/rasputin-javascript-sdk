import type {
	FrameResolution,
	IngestOrigin,
	IngestStackFrame,
} from '../create-ingest-event/create-ingest-event-types';
import type { RasputinEnvironment } from '../environment';
import type { Frame } from '../normalize-frames/normalize-frames';
import type { RawFrame } from '../parse-stack/raw-frame';

/** Count-only ingest payload — identity fields match wire {@link IngestEvent}. */
export type IngestSummary = {
	count: number;
	window_start: string;
	window_end: string;
	type: string;
	message: string;
	stack_frames: IngestStackFrame[];
	code?: string | null;
	environment: RasputinEnvironment;
	origin: IngestOrigin;
	resolution: FrameResolution;
	release: string;
	grouping_ref?: string;
	request?: {
		method?: string | null;
		route?: string | null;
	};
};

export type SummaryIdentity = Pick<
	IngestSummary,
	'type' | 'message' | 'stack_frames' | 'origin' | 'code' | 'resolution'
>;

export type SuppressionDecideInput = {
	errorType: string;
	message: string;
	frames: Frame[];
	/** Full parsed stack — re-resolved at flush so summary frames match exemplars. */
	rawFrames?: RawFrame[];
	origin: IngestOrigin;
	code?: string | null;
	environment: RasputinEnvironment;
	release: string;
	route?: string | null;
	method?: string | null;
	/** Injectable clock for tests. */
	now?: number;
};

export type SuppressionDecideResult =
	| { action: 'send'; priority: 'first' | 'repeat' }
	| { action: 'suppress' };

export type CreateSuppressionOptions = {
	windowMs?: number;
	capPerWindow?: number;
	/** LRU cap on in-process burst buckets (burstKey), not server fingerprints. */
	maxBurstBuckets?: number;
	/** Cap on drained-but-not-yet-sent window summaries. Oldest drafts are dropped. */
	maxPendingSummaries?: number;
};

export type PrepareSummaryFrames = (
	raw: RawFrame[],
) => Promise<Pick<SummaryIdentity, 'stack_frames' | 'resolution'>>;
