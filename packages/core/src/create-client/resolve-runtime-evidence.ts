import { Buffer } from 'node:buffer';
import type { RequestContext } from '../create-ingest-event/create-ingest-event-types';
import type { RuntimeExecutionState } from '../create-ingest-event/runtime-execution-state-types';
import type { CaptureContext, CreateClientHooks } from './create-client-types';
import { isRuntimeStateUnavailable } from './error-observation';

const RUNTIME_STATE_ENCODED_BYTES = Symbol.for('rasputin.runtime_state_encoded_bytes');

const jsonUtf8Bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

const withCaptureRequestLabels = (
	state: RuntimeExecutionState,
	request: RequestContext | undefined,
): RuntimeExecutionState => {
	if (!request) return state;
	const labeled: RuntimeExecutionState = {
		...state,
		execution: {
			...state.execution,
			request: { ...state.execution.request, ...request },
		},
	};
	const cached = Reflect.get(state, RUNTIME_STATE_ENCODED_BYTES);
	if (typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0) return labeled;
	try {
		// Nested JSON of `execution` matches that subtree's contribution to the snapshot.
		const next = cached + (jsonUtf8Bytes(labeled.execution) - jsonUtf8Bytes(state.execution));
		if (!Number.isFinite(next) || next < 0) return labeled;
		Object.defineProperty(labeled, RUNTIME_STATE_ENCODED_BYTES, {
			value: next,
			enumerable: false,
			configurable: true,
		});
	} catch {
		// Leave the copy uncached so callers stringify the labeled snapshot.
	}
	return labeled;
};

/**
 * selected → use it
 * explicitly unavailable → stop
 * observation → materialize that handle only
 * unresolved / bare capture → no search
 */
export const resolveRuntimeEvidence = (
	context: CaptureContext | undefined,
	hooks: CreateClientHooks,
): RuntimeExecutionState | undefined => {
	if (!context) return undefined;
	if (isRuntimeStateUnavailable(context.runtimeState)) return undefined;
	if (context.runtimeState) return withCaptureRequestLabels(context.runtimeState, context.request);
	if (!context.observation) return undefined;
	try {
		const state = hooks.resolveObservation?.(context.observation);
		return state ? withCaptureRequestLabels(state, context.request) : undefined;
	} catch {
		return undefined;
	}
};
