import {
	type RuntimeCaptureProfile,
	type RuntimeExecutionEvent,
	type RuntimeExecutionState,
	type RuntimeStateSizeTruncation,
	rasputinUnavailable,
} from '@rasputin-ai/core';

export const MAX_RUNTIME_STATE_BYTES = 256 * 1024; // 256 KiB

const VALUE_OMITTED_REASON = 'runtime_state_size_budget';
const RUNTIME_STATE_ENCODED_BYTES = Symbol.for('rasputin.runtime_state_encoded_bytes');

const encodedBytes = (state: RuntimeExecutionState) => {
	const bytes = Buffer.byteLength(JSON.stringify(state), 'utf8');

	Object.defineProperty(state, RUNTIME_STATE_ENCODED_BYTES, {
		value: bytes,
		enumerable: false,
		configurable: true,
	});

	return bytes;
};

const sizeMetadata = (originalBytes: number): RuntimeStateSizeTruncation => ({
	reason: 'runtime_state_size_budget',
	originalBytes,
	finalBytes: 0,
	maximumBytes: MAX_RUNTIME_STATE_BYTES,
	eventValuesDropped: 0,
	eventsDropped: 0,
	functionDefinitionsDropped: 0,
});

const withSizeMetadata = (
	state: RuntimeExecutionState,
	size: RuntimeStateSizeTruncation,
): RuntimeExecutionState => ({
	...state,
	truncated: {
		eventsDropped: state.truncated?.eventsDropped ?? 0,
		...state.truncated,
		size,
	},
});

const settleFinalBytes = (state: RuntimeExecutionState): RuntimeExecutionState => {
	const size = state.truncated?.size;
	if (!size) return state;
	for (let attempt = 0; attempt < 3; attempt++) {
		const encoded = encodedBytes(state);
		if (size.finalBytes === encoded) break;
		size.finalBytes = encoded;
	}
	return state;
};

const dropEventValues = (
	events: RuntimeExecutionEvent[],
): { events: RuntimeExecutionEvent[]; dropped: number } => {
	let dropped = 0;
	const marker = () => rasputinUnavailable(VALUE_OMITTED_REASON);
	const bounded = events.map((event) => {
		if (event.type === 'function_enter') {
			if (event.args === undefined) return event;
			dropped += event.args.length;
			return { ...event, args: event.args.map(marker) };
		}
		if (event.type === 'function_exit' && 'returnValue' in event) {
			dropped++;
			return { ...event, returnValue: marker() };
		}
		if (event.type === 'function_throw' && 'error' in event) {
			dropped++;
			return { ...event, error: marker() };
		}
		return event;
	});
	return { events: bounded, dropped };
};

const truncateUtf8 = (value: string | undefined, maximumBytes: number) => {
	if (value === undefined || Buffer.byteLength(value, 'utf8') <= maximumBytes) return value;
	let low = 0;
	let high = value.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(value.slice(0, middle), 'utf8') <= maximumBytes) low = middle;
		else high = middle - 1;
	}
	return value.slice(0, low);
};

const minimalState = (
	state: RuntimeExecutionState,
	size: RuntimeStateSizeTruncation,
): RuntimeExecutionState => {
	const request = state.execution.request;
	const execution = {
		kind: state.execution.kind,
		...(state.execution.name === undefined
			? {}
			: { name: truncateUtf8(state.execution.name, 4 * 1024) }),
		...(request
			? {
					request: {
						...(request.method == null ? {} : { method: truncateUtf8(request.method, 1024) }),
						...(request.route == null ? {} : { route: truncateUtf8(request.route, 4 * 1024) }),
						...(request.status == null ? {} : { status: request.status }),
					},
				}
			: {}),
	};
	return withSizeMetadata(
		{
			version: 4,
			captureProfile: {
				source: state.captureProfile.source,
				functionBoundaries: state.captureProfile.functionBoundaries === 'none' ? 'none' : 'partial',
				functionValues: 'none',
				timings: state.captureProfile.timings === 'none' ? 'none' : 'partial',
			},
			executionId: truncateUtf8(state.executionId, 256) ?? '',
			startedAt: truncateUtf8(state.startedAt, 128) ?? '',
			durationMs: Number.isFinite(state.durationMs) ? state.durationMs : 0,
			recorder: {
				inlineWallTimeMs:
					state.recorder && Number.isFinite(state.recorder.inlineWallTimeMs)
						? state.recorder.inlineWallTimeMs
						: 0,
			},
			execution,
			functions: [],
			events: [],
			...(state.capture ? { capture: { ...state.capture } } : {}),
		},
		size,
	);
};

/**
 * Bound the complete compact-JSON runtime state after materialization. Captured function
 * values and execution input are omitted above 256 KiB before call history; call
 * boundaries and timings remain until a final pathological-metadata fallback is required.
 */
export const enforceRuntimeStateSizeBudget = (
	input: RuntimeExecutionState,
): RuntimeExecutionState => {
	const initialBytes = encodedBytes(input);
	const existingSize = input.truncated?.size;
	if (existingSize && initialBytes <= MAX_RUNTIME_STATE_BYTES) return settleFinalBytes(input);
	if (initialBytes <= MAX_RUNTIME_STATE_BYTES) return input;

	const originalBytes = existingSize?.originalBytes ?? initialBytes;
	const size = sizeMetadata(originalBytes);
	let state = input;

	const captureProfile: RuntimeCaptureProfile = {
		...state.captureProfile,
		functionValues: state.captureProfile.functionValues === 'none' ? 'none' : 'selective',
	};

	const stripped = dropEventValues(state.events);

	size.eventValuesDropped += stripped.dropped;
	state = settleFinalBytes(
		withSizeMetadata({ ...state, captureProfile, events: stripped.events }, size),
	);

	if (encodedBytes(state) <= MAX_RUNTIME_STATE_BYTES) return state;

	if ('input' in state) {
		size.eventValuesDropped += 1;
		state = settleFinalBytes(
			withSizeMetadata({ ...state, input: rasputinUnavailable(VALUE_OMITTED_REASON) }, size),
		);
		if (encodedBytes(state) <= MAX_RUNTIME_STATE_BYTES) return state;
	}

	size.eventsDropped += state.events.length;
	size.functionDefinitionsDropped += state.functions.length;
	state = settleFinalBytes(
		withSizeMetadata(
			{
				...state,
				captureProfile: {
					...state.captureProfile,
					functionBoundaries:
						state.captureProfile.functionBoundaries === 'none' ? 'none' : 'partial',
					functionValues: 'none',
					timings: state.captureProfile.timings === 'none' ? 'none' : 'partial',
				},
				functions: [],
				events: [],
				truncated: {
					eventsDropped: (state.truncated?.eventsDropped ?? 0) + size.eventsDropped,
					size,
				},
			},
			size,
		),
	);
	if (encodedBytes(state) <= MAX_RUNTIME_STATE_BYTES) return state;

	state = settleFinalBytes(minimalState(state, size));
	if (encodedBytes(state) <= MAX_RUNTIME_STATE_BYTES) return state;

	const emergency: RuntimeExecutionState = {
		version: 4,
		captureProfile: {
			source: state.captureProfile.source,
			functionBoundaries: 'partial',
			functionValues: 'none',
			timings: 'partial',
		},
		executionId: '',
		startedAt: '',
		durationMs: 0,
		execution: { kind: state.execution.kind },
		functions: [],
		events: [],
		truncated: { eventsDropped: size.eventsDropped, size },
	};
	return settleFinalBytes(emergency);
};

export const runtimeStateEncodedBytes = encodedBytes;
