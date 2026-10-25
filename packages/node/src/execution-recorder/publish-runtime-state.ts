import type { RuntimeCaptureCoverage, RuntimeExecutionEvent } from '@rasputin-ai/core';

const measured = (value: number | undefined): value is number => typeof value === 'number';

/** True when every retained call has the timings a fully timed snapshot publishes. */
export const eventsAreFullyTimed = (events: RuntimeExecutionEvent[]): boolean => {
	for (const event of events) {
		if (
			event.type === 'function_enter' ||
			event.type === 'awaited' ||
			event.type === 'expression_observed'
		) {
			if (!measured(event.timestampMs)) return false;
			continue;
		}
		if (event.type === 'function_exit' || event.type === 'function_throw') {
			if (!measured(event.timestampMs) || !measured(event.durationMs)) return false;
			continue;
		}
		const sampled =
			event.sampledDurationCount ??
			(measured(event.totalDurationMs) ? event.suppressedCallCount : 0);
		if (
			!measured(event.timestampMs) ||
			!measured(event.totalDurationMs) ||
			sampled !== event.suppressedCallCount
		) {
			return false;
		}
	}
	return true;
};

/** Coverage of the timings actually retained, ignoring events that were never stored. */
export const retainedTimingsCoverage = (
	events: RuntimeExecutionEvent[],
): RuntimeCaptureCoverage => {
	let sawMeasured = false;
	let sawMissing = false;
	const mark = (complete: boolean) => {
		if (complete) sawMeasured = true;
		else sawMissing = true;
	};
	for (const event of events) {
		if (
			event.type === 'function_enter' ||
			event.type === 'awaited' ||
			event.type === 'expression_observed'
		) {
			mark(measured(event.timestampMs));
			continue;
		}
		if (event.type === 'function_exit' || event.type === 'function_throw') {
			const stamped = measured(event.timestampMs);
			const timed = measured(event.durationMs);
			if (stamped && timed) mark(true);
			else if (!stamped && !timed) mark(false);
			else {
				sawMeasured = true;
				sawMissing = true;
			}
			continue;
		}
		const sampled =
			event.sampledDurationCount ??
			(measured(event.totalDurationMs) ? event.suppressedCallCount : 0);
		if (sampled > 0) sawMeasured = true;
		if (sampled < event.suppressedCallCount || !measured(event.timestampMs)) sawMissing = true;
	}
	if (sawMeasured && sawMissing) return 'partial';
	if (sawMeasured) return 'full';
	return 'none';
};

/** Fully timed groups keep totalDurationMs and do not repeat it as a sampled sum. */
export const asFullyTimedEvents = (events: RuntimeExecutionEvent[]): RuntimeExecutionEvent[] =>
	events.map((event) => {
		if (event.type !== 'function_calls_suppressed') return event;
		return {
			type: 'function_calls_suppressed',
			functionId: event.functionId,
			suppressedCallCount: event.suppressedCallCount,
			...(event.parentCallId === undefined ? {} : { parentCallId: event.parentCallId }),
			...(event.timestampMs === undefined ? {} : { timestampMs: event.timestampMs }),
			...(event.lastTimestampMs === undefined ? {} : { lastTimestampMs: event.lastTimestampMs }),
			...(event.totalDurationMs === undefined ? {} : { totalDurationMs: event.totalDurationMs }),
		};
	});
