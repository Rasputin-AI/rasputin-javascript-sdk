import type { BrowserFrame } from './browser-frames';
import type { BrowserIngestEvent, BrowserIngestRuntimeState } from './ingest-types';

const MAX_MESSAGE_BYTES = 8 * 1024;
const MAX_STACK_FRAMES = 50;
const utf8 = new TextEncoder();

const truncateMessage = (value: string): string => {
	if (utf8.encode(value).byteLength <= MAX_MESSAGE_BYTES) return value;
	let end = Math.min(value.length, MAX_MESSAGE_BYTES);
	while (end > 0 && utf8.encode(value.slice(0, end)).byteLength > MAX_MESSAGE_BYTES) end -= 1;
	return value.slice(0, end);
};

const errorFields = (error: unknown): { type: string; message: string; code?: string } => {
	if (error instanceof Error) {
		const code =
			'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')
				? String(error.code)
				: undefined;
		return {
			type: error.name || 'Error',
			message: error.message || String(error),
			...(code === undefined ? {} : { code }),
		};
	}
	if (typeof error === 'string') return { type: 'string', message: error };
	return { type: 'Error', message: String(error) };
};

export const createBrowserIngestEvent = (input: {
	error: unknown;
	frames: BrowserFrame[];
	environment: string;
	release: string;
	runtimeState?: BrowserIngestRuntimeState;
}): BrowserIngestEvent => {
	const extracted = errorFields(input.error);
	const event: BrowserIngestEvent = {
		type: extracted.type,
		message: truncateMessage(extracted.message),
		stack_frames: input.frames.slice(0, MAX_STACK_FRAMES).flatMap((frame) => {
			const filename = frame.generated.file.trim();
			if (!filename) return [];
			return [
				{
					filename,
					...(frame.function ? { function: frame.function } : {}),
					...(frame.generated.line !== undefined ? { lineno: frame.generated.line } : {}),
					...(frame.generated.column !== undefined ? { colno: frame.generated.column } : {}),
					in_app: frame.in_app,
				},
			];
		}),
		occurred_at: new Date().toISOString(),
		environment: input.environment,
		origin: 'client',
		resolution: 'none',
		release: input.release,
	};
	if (extracted.code !== undefined) event.code = extracted.code;
	if (input.runtimeState) event.runtime_state = input.runtimeState;
	return event;
};
