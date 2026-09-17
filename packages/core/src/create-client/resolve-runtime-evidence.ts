import type { RequestContext } from '../create-ingest-event/create-ingest-event-types';
import type { RuntimeExecutionState } from '../create-ingest-event/runtime-execution-state-types';
import type { CaptureContext, CreateClientHooks } from './create-client-types';
import { isRuntimeStateUnavailable } from './error-observation';

const withCaptureRequestLabels = (
	state: RuntimeExecutionState,
	request: RequestContext | undefined,
): RuntimeExecutionState => {
	if (!request) return state;
	return {
		...state,
		execution: {
			...state.execution,
			request: { ...state.execution.request, ...request },
		},
	};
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
