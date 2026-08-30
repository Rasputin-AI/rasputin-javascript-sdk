import type { Frame } from '../normalize-frames/normalize-frames';
import type { SourcePosition } from '../source-identity/source-identity';
import type { RuntimeExecutionState } from './runtime-execution-state-types';

export type IngestOrigin = 'server' | 'client';

export type FrameResolution = 'exact' | 'partial' | 'none';

/** Wire stack frame — matches apps/api ingest StackFrame. */
export type IngestStackFrame = {
	filename: string;
	source?: SourcePosition;
	function?: string;
	lineno?: number;
	colno?: number;
	in_app: boolean;
};

/** Wire event — matches apps/api ingest IngestEvent. */
export type IngestEvent = {
	type: string;
	message: string;
	stack_frames: IngestStackFrame[];
	code?: string | null;
	occurred_at: string;
	environment: string;
	origin: IngestOrigin;
	/** Whether stack frames were source-map resolved before send. */
	resolution?: FrameResolution;
	release: string;
	request?: {
		method?: string | null;
		route?: string | null;
		status?: number | null;
	};
	/** Bounded runtime state atomically associated with this error occurrence. */
	runtime_state?: RuntimeExecutionState;
};

export type RequestContext = {
	method?: string | null;
	/** Route pattern (`/users/:id`), never a resolved URL with IDs. */
	route?: string | null;
	status?: number | null;
};

export type CreateIngestEventInput = {
	error: unknown;
	frames: Frame[];
	environment: string;
	resolution: FrameResolution;
	release: string;
	request?: RequestContext;
	origin: IngestOrigin;
	occurredAt?: Date | string;
	code?: string | null;
	runtimeState?: RuntimeExecutionState;
};
