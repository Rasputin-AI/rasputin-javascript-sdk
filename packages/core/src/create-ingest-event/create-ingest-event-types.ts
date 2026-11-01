import type { RasputinEnvironment } from '../environment';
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
	environment: RasputinEnvironment;
	origin: IngestOrigin;
	/** Whether stack frames were source-map resolved before send. */
	resolution: FrameResolution;
	release: string;
	request?: {
		method?: string | null;
		route?: string | null;
		status?: number | null;
	};
	/** Bounded runtime state atomically associated with this error occurrence. */
	runtime_state?: RuntimeExecutionState;
	/** Opaque UUID minted for this burst bucket; mapped after Jev-or-create. */
	grouping_ref?: string;
};

/** HTTP details attached to an error. Framework plugins fill this in for route failures. */
export type RequestContext = {
	/** HTTP method, such as `GET` or `POST`. */
	method?: string | null;
	/** Route pattern (`/users/:id`), never a URL with a real user id in it. */
	route?: string | null;
	/** Response status when the error was reported, such as `500`. */
	status?: number | null;
};

export type CreateIngestEventInput = {
	error: unknown;
	frames: Frame[];
	environment: RasputinEnvironment;
	resolution: FrameResolution;
	release: string;
	request?: RequestContext;
	origin: IngestOrigin;
	occurredAt?: Date | string;
	code?: string | null;
	runtimeState?: RuntimeExecutionState;
};
