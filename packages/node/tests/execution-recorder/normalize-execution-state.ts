/**
 * Strips timestamps and other volatile fields so recorder tests can assert on call-tree shape
 * without depending on wall-clock values.
 */
import { expect } from 'bun:test';
import type { ExecutionState } from '../../src/execution-recorder/execution-recorder-types';

type NormalizedEvent = Record<string, unknown>;

const stripTime = (event: ExecutionState['events'][number]): NormalizedEvent => {
	const normalized: NormalizedEvent = { ...event };
	delete normalized.timestampMs;
	delete normalized.durationMs;
	delete normalized.lastTimestampMs;
	delete normalized.totalDurationMs;
	delete normalized.sampledDurationCount;
	delete normalized.sampledDurationMs;
	return normalized;
};

/** Replace execution IDs and timestamps so golden states compare deterministically. */
export const normalizeExecutionState = (state: ExecutionState | undefined) => {
	if (!state) return undefined;
	return {
		version: state.version,
		captureProfile: state.captureProfile,
		executionId: '<executionId>',
		startedAt: '<startedAt>',
		durationMs: 0,
		recorder: { inlineWallTimeMs: 0 },
		execution: state.execution,
		functions: state.functions,
		events: state.events.map(stripTime),
		...(state.truncated ? { truncated: state.truncated } : {}),
		...(state.capture ? { capture: state.capture } : {}),
		...(state.durationSampling ? { durationSampling: state.durationSampling } : {}),
	};
};

export const expectCompleteCallTree = (events: ExecutionState['events']) => {
	const enters = new Map(
		events.filter((event) => event.type === 'function_enter').map((event) => [event.callId, event]),
	);
	for (const event of events) {
		if (event.type === 'function_exit' || event.type === 'function_throw') {
			expect(enters.has(event.callId)).toBeTrue();
		}
		if (
			(event.type === 'function_enter' || event.type === 'function_calls_suppressed') &&
			event.parentCallId !== undefined
		) {
			expect(enters.has(event.parentCallId)).toBeTrue();
		}
	}
};
