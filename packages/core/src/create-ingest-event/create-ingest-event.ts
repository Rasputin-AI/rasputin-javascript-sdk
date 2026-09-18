import type { Frame } from '../normalize-frames/normalize-frames';
import type {
	CreateIngestEventInput,
	FrameResolution,
	IngestEvent,
	IngestStackFrame,
	RequestContext,
} from './create-ingest-event-types';
import { truncateIngestMessage } from './truncate-ingest-message';

export const MAX_STACK_FRAMES = 50;

const messageFromObject = (error: object): string => {
	if ('message' in error && typeof error.message === 'string' && error.message) {
		return error.message;
	}
	if (
		'error' in error &&
		error.error !== null &&
		typeof error.error === 'object' &&
		'message' in error.error &&
		typeof error.error.message === 'string'
	) {
		return error.error.message;
	}
	if (
		'body' in error &&
		error.body !== null &&
		typeof error.body === 'object' &&
		'message' in error.body &&
		typeof error.body.message === 'string'
	) {
		return error.body.message;
	}
	return '';
};

const errorFields = (error: unknown): { type: string; message: string; code?: string | null } => {
	if (error instanceof Error) {
		const code =
			'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')
				? String(error.code)
				: undefined;
		return {
			type: error.name || 'Error',
			message: error.message || String(error),
			code,
		};
	}

	if (typeof error === 'string') {
		return { type: 'string', message: error };
	}

	if (error !== null && typeof error === 'object') {
		const message = messageFromObject(error);
		if (message) {
			const type =
				'name' in error && typeof error.name === 'string' && error.name ? error.name : 'Error';
			return { type, message };
		}
	}

	return { type: 'Error', message: String(error) };
};

const toStackFrame = (frame: Frame): IngestStackFrame | null => {
	const preferred = frame.original ?? frame.generated;
	const filename = (preferred.file || frame.generated.file).trim();
	if (!filename) return null;

	const fn = frame.function ?? frame.original?.name;
	return {
		filename,
		...(frame.source ? { source: frame.source } : {}),
		...(fn ? { function: fn } : {}),
		...(preferred.line !== undefined ? { lineno: preferred.line } : {}),
		...(preferred.column !== undefined ? { colno: preferred.column } : {}),
		in_app: frame.in_app,
	};
};

const sanitizeRequest = (request: RequestContext | undefined) => {
	if (!request) return undefined;
	const { method, route, status } = request;
	if (method == null && route == null && status == null) return undefined;
	return {
		...(method != null ? { method } : {}),
		...(route != null ? { route } : {}),
		...(status != null ? { status } : {}),
	};
};

export const framesToStackFrames = (frames: Frame[]): IngestStackFrame[] =>
	frames
		.slice(0, MAX_STACK_FRAMES)
		.map(toStackFrame)
		.filter((frame): frame is IngestStackFrame => frame !== null);

/** Rewrite stack frames + resolution after flush-time source-map resolution. */
export const withResolvedFrames = (
	event: IngestEvent,
	frames: Frame[],
	resolution: FrameResolution,
): IngestEvent => ({
	...event,
	stack_frames: framesToStackFrames(frames),
	resolution,
});

/** Build a wire-ready ingest event from a captured error + normalized frames. */
export const createIngestEvent = (input: CreateIngestEventInput): IngestEvent => {
	const extracted = errorFields(input.error);
	const occurred =
		input.occurredAt === undefined
			? new Date().toISOString()
			: typeof input.occurredAt === 'string'
				? input.occurredAt
				: input.occurredAt.toISOString();

	const event: IngestEvent = {
		type: extracted.type,
		message: truncateIngestMessage(extracted.message),
		stack_frames: framesToStackFrames(input.frames),
		occurred_at: occurred,
		environment: input.environment,
		origin: input.origin,
		resolution: input.resolution,
		release: input.release,
	};

	const code = input.code !== undefined ? input.code : extracted.code;
	if (code !== undefined) event.code = code;

	const request = sanitizeRequest(input.request);
	if (request) event.request = request;
	if (input.runtimeState) event.runtime_state = input.runtimeState;

	return event;
};
