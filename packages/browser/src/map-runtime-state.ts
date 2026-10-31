import type { ExecutionSnapshot, RecorderEvent } from './browser-runtime-types';
import type { BrowserIngestRuntimeState } from './ingest-types';

const compactName = (moduleIndex?: number, planIndex?: number): string | undefined => {
	if (moduleIndex === undefined || planIndex === undefined) return undefined;
	return `${moduleIndex}.${planIndex}`;
};

const mapFunction = (
	fn: ExecutionSnapshot['functions'][number],
): BrowserIngestRuntimeState['functions'][number] => {
	const compact = compactName(fn.moduleIndex, fn.planIndex);
	const definition: BrowserIngestRuntimeState['functions'][number] = {
		functionId: compact ?? fn.functionId,
		name: fn.name || compact || fn.functionId,
	};
	if (fn.packageRelativePath) {
		definition.source = {
			packageRelativePath: fn.packageRelativePath,
			...(fn.packageName ? { packageName: fn.packageName } : {}),
			...(fn.line ? { line: fn.line } : {}),
			...(fn.column ? { column: fn.column } : {}),
		};
	}
	if (fn.moduleIndex !== undefined) definition.moduleIndex = fn.moduleIndex;
	if (fn.planIndex !== undefined) definition.planIndex = fn.planIndex;
	if (fn.params && fn.params.length > 0) definition.params = fn.params;
	return definition;
};

const measuredDurationMs = (startedAt: number | undefined, endedAt: number): number | undefined =>
	startedAt !== undefined && endedAt > startedAt ? endedAt - startedAt : undefined;

const mapEvents = (events: RecorderEvent[]): BrowserIngestRuntimeState['events'] => {
	const enteredAt = new Map<number, number>();
	const mapped: BrowserIngestRuntimeState['events'] = [];
	for (const event of events) {
		if (event.type === 'function_enter') {
			enteredAt.set(event.callId, event.timestampMs);
			mapped.push({
				type: 'function_enter',
				callId: event.callId,
				functionId: event.functionId,
				timestampMs: event.timestampMs,
				...(event.args !== undefined ? { args: event.args } : {}),
				...(event.argsOmitted ? { argsOmitted: true } : {}),
				...(event.parentCallId === undefined ? {} : { parentCallId: event.parentCallId }),
				...(event.materialized === 'throw-time' ? { capturedAt: 'throw' } : {}),
				provenance: event.provenance,
			});
			continue;
		}
		if (event.type === 'function_exit') {
			const durationMs = measuredDurationMs(enteredAt.get(event.callId), event.timestampMs);
			mapped.push({
				type: 'function_exit',
				callId: event.callId,
				timestampMs: event.timestampMs,
				...(durationMs === undefined ? {} : { durationMs }),
				...(event.returnValue === undefined ? {} : { returnValue: event.returnValue }),
			});
			continue;
		}
		if (event.type === 'function_throw') {
			const durationMs = measuredDurationMs(enteredAt.get(event.callId), event.timestampMs);
			mapped.push({
				type: 'function_throw',
				callId: event.callId,
				timestampMs: event.timestampMs,
				...(durationMs === undefined ? {} : { durationMs }),
				...(event.error === undefined ? {} : { error: event.error }),
			});
			continue;
		}
		if (event.type === 'function_calls_suppressed') {
			mapped.push({
				type: 'function_calls_suppressed',
				functionId: event.functionId,
				timestampMs: event.timestampMs,
				suppressedCallCount: event.suppressedCallCount,
				...(event.parentCallId === undefined ? {} : { parentCallId: event.parentCallId }),
			});
			continue;
		}
		if (event.type === 'awaited') {
			mapped.push({
				type: 'awaited',
				callId: event.callId,
				timestampMs: event.timestampMs,
				...(event.value === undefined ? {} : { value: event.value }),
				...(event.omitted ? { omitted: true } : {}),
			});
			continue;
		}
		mapped.push({
			type: 'expression_observed',
			siteId: event.siteId,
			timestampMs: event.timestampMs,
			value: event.value,
			...(event.callId === undefined ? {} : { callId: event.callId }),
		});
	}
	return mapped;
};

export const mapBrowserRuntimeState = (
	snapshot: ExecutionSnapshot,
	buildId?: string,
): BrowserIngestRuntimeState => {
	const valuesOff = snapshot.captureProfile === 'values-off';
	const helpersSparse = snapshot.captureProfile === 'helpers-sparse';
	const notes = snapshot.provenanceNotes;
	const valuesOmitted = notes.includes('value observations omitted');
	const structuralTruncated = notes.includes('structural events truncated');
	const holdClosed = notes.includes('closed by hold budget');
	const openCapped = notes.includes('maximum open executions reached');
	const boundariesPartial = structuralTruncated || holdClosed || openCapped || helpersSparse;
	const valuesPartial = valuesOmitted || valuesOff;
	const state: BrowserIngestRuntimeState = {
		version: 4,
		captureProfile: {
			source: 'automatic',
			functionBoundaries: boundariesPartial ? 'partial' : 'full',
			functionValues:
				snapshot.captureMode === 'values' && !valuesOff
					? valuesOmitted
						? 'selective'
						: 'full'
					: 'none',
			timings: 'partial',
		},
		executionId: snapshot.executionId,
		execution: {
			kind: snapshot.kind,
			...(snapshot.eventType ? { name: snapshot.eventType, eventType: snapshot.eventType } : {}),
		},
		functions: snapshot.functions.map(mapFunction),
		events: mapEvents(snapshot.events),
	};
	if (snapshot.startedAtIso) state.startedAt = snapshot.startedAtIso;
	if (snapshot.durationMs > 0) state.durationMs = snapshot.durationMs;
	if (buildId) state.buildId = buildId;
	if (valuesOff || helpersSparse || valuesPartial || boundariesPartial) {
		let reason: string;
		if (valuesOff) {
			reason = 'values_off';
		} else if (helpersSparse) {
			reason = 'helpers_sparse';
		} else if (holdClosed) {
			reason = 'long_lived_execution_budget';
		} else if (openCapped) {
			reason = 'open_execution_budget';
		} else if (valuesOmitted) {
			reason = 'value_observations_omitted';
		} else {
			reason = 'structural_events_truncated';
		}
		state.capture = {
			completeness: 'partial',
			reason,
		};
	}
	if (snapshot.historyLinks.length > 0) {
		state.historyLinks = snapshot.historyLinks.map((link) => ({
			executionId: link.executionId,
			relationship: link.relationship,
			...(link.key === undefined ? {} : { key: link.key }),
		}));
	}
	if (snapshot.provenanceNotes.length > 0) state.notes = snapshot.provenanceNotes;
	return state;
};
