import { describe, expect, test } from 'bun:test';
import type { ExecutionSnapshot } from '../src/browser-runtime-types.ts';
import { mapBrowserRuntimeState } from '../src/map-runtime-state.ts';

const snapshot = (overrides: Partial<ExecutionSnapshot> = {}): ExecutionSnapshot => ({
	executionId: 'ex_1',
	kind: 'interaction',
	eventType: 'click',
	startedAt: 10,
	durationMs: 25,
	provenanceNotes: ['structural events truncated'],
	functions: [
		{
			functionId: 'rf_unused',
			name: 'checkout',
			packageName: null,
			packageRelativePath: 'src/flow.ts',
			line: 12,
			column: 1,
			captureClass: 'full',
			moduleIndex: 3,
			planIndex: 1,
		},
	],
	events: [
		{
			type: 'function_enter',
			callId: 1,
			functionId: '3.1',
			timestampMs: 0,
			provenance: 'observed',
			args: [{ kind: 'primitive', value: 'cart' }],
		},
		{
			type: 'awaited',
			callId: 1,
			timestampMs: 8,
		},
		{
			type: 'function_throw',
			callId: 1,
			timestampMs: 25,
			errorName: 'TypeError',
			errorMessage: 'boom',
		},
	],
	captureMode: 'values',
	writes: [],
	reads: [],
	historyLinks: [{ executionId: 'ex_0', relationship: 'last-observed-write', key: 'cart' }],
	...overrides,
});

describe('mapBrowserRuntimeState', () => {
	test('preserves browser honesty fields and compact ids', () => {
		const state = mapBrowserRuntimeState(snapshot(), 'b_1');
		expect(state.execution.kind).toBe('interaction');
		expect(state.execution.eventType).toBe('click');
		expect(state.buildId).toBe('b_1');
		expect(state.browser?.buildId).toBe('b_1');
		expect(state.functions[0]?.functionId).toBe('3.1');
		expect(state.functions[0]?.name).toBe('checkout');
		expect(state.functions[0]?.source).toEqual({
			packageRelativePath: 'src/flow.ts',
			line: 12,
			column: 1,
		});
		expect(state.functions[0]?.moduleIndex).toBe(3);
		expect(state.events.map((event) => event.type)).toEqual([
			'function_enter',
			'awaited',
			'function_throw',
		]);
		const enter = state.events[0];
		expect(enter?.type === 'function_enter' ? enter.provenance : undefined).toBe('observed');
		const thrown = state.events[2];
		expect(thrown?.type === 'function_throw' ? thrown.durationMs : undefined).toBe(25);
		expect(thrown?.type === 'function_throw' ? thrown.error : undefined).toEqual({
			name: 'TypeError',
			message: 'boom',
		});
		expect(state.historyLinks?.[0]?.relationship).toBe('last-observed-write');
		expect(state.notes).toEqual(['structural events truncated']);
		expect(state.capture).toEqual({
			completeness: 'partial',
			reason: 'structural_events_truncated',
		});
	});

	test('unknown throw metadata stays omitted', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				events: [
					{
						type: 'function_enter',
						callId: 1,
						functionId: '3.1',
						timestampMs: 0,
						provenance: 'observed',
					},
					{
						type: 'function_throw',
						callId: 1,
						timestampMs: 25,
					},
				],
			}),
		);
		const thrown = state.events[1];
		expect(thrown?.type).toBe('function_throw');
		expect(thrown && 'error' in thrown ? thrown.error : undefined).toBeUndefined();
	});

	test('open-cap pressure is not process memory budget', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				provenanceNotes: ['maximum open executions reached'],
			}),
		);
		expect(state.capture).toEqual({
			completeness: 'partial',
			reason: 'open_execution_budget',
		});
	});

	test('hold-budget pressure stays long-lived, not process memory', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				provenanceNotes: ['closed by hold budget'],
			}),
		);
		expect(state.capture).toEqual({
			completeness: 'partial',
			reason: 'long_lived_execution_budget',
		});
	});

	test('preserves nested throw references', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				events: [
					{
						type: 'function_enter',
						callId: 1,
						functionId: '3.1',
						timestampMs: 0,
						provenance: 'observed',
					},
					{
						type: 'function_enter',
						callId: 2,
						functionId: '3.2',
						timestampMs: 1,
						provenance: 'observed',
						parentCallId: 1,
					},
					{
						type: 'function_throw',
						callId: 2,
						timestampMs: 20,
						errorName: 'Error',
						errorMessage: 'blocked',
					},
					{
						type: 'function_throw',
						callId: 1,
						timestampMs: 21,
						error: { __rasputin_type: 'ErrorReference', callId: 2 },
					},
				],
			}),
			'b_1',
		);
		expect(state.events[2]).toMatchObject({
			type: 'function_throw',
			callId: 2,
			error: { name: 'Error', message: 'blocked' },
		});
		expect(state.events[3]).toMatchObject({
			type: 'function_throw',
			callId: 1,
			error: { __rasputin_type: 'ErrorReference', callId: 2 },
		});
	});

	test('keeps missing arguments distinct from zero arguments', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				events: [
					{
						type: 'function_enter',
						callId: 1,
						functionId: '3.1',
						timestampMs: 0,
						provenance: 'observed',
						args: [],
					},
					{
						type: 'function_enter',
						callId: 2,
						functionId: '3.2',
						timestampMs: 1,
						provenance: 'observed',
						argsOmitted: true,
					},
				],
			}),
		);
		expect(state.events[0]).toMatchObject({ type: 'function_enter', args: [] });
		expect(state.events[1]).toMatchObject({ type: 'function_enter', argsOmitted: true });
		expect(state.events[1] && 'args' in state.events[1] ? state.events[1].args : undefined).toBe(
			undefined,
		);
	});

	test('omits compile identity when no buildId is supplied', () => {
		const state = mapBrowserRuntimeState(snapshot());
		expect(state.buildId).toBeUndefined();
		expect(state.browser?.buildId).toBeUndefined();
	});

	test('value omission is selective and partial, not full/complete', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				partial: true,
				provenanceNotes: ['value observations omitted'],
				captureProfile: 'normal',
			}),
		);
		expect(state.captureProfile.functionValues).toBe('selective');
		expect(state.captureProfile.functionBoundaries).toBe('full');
		expect(state.capture).toEqual({
			completeness: 'partial',
			reason: 'value_observations_omitted',
		});
		expect(state.capture?.valuesDropped).toBeUndefined();
		expect(state.capture?.eventsDropped).toBeUndefined();
		expect(state.truncated).toBeUndefined();
	});

	test('omits unmeasured execution clocks and same-tick exit duration', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				durationMs: 0,
				startedAtIso: undefined,
				events: [
					{
						type: 'function_enter',
						callId: 1,
						functionId: '3.1',
						timestampMs: 10,
						provenance: 'observed',
					},
					{
						type: 'function_exit',
						callId: 1,
						timestampMs: 10,
					},
				],
			}),
		);
		expect(state.startedAt).toBeUndefined();
		expect(state.durationMs).toBeUndefined();
		expect(state.captureProfile.timings).toBe('partial');
		const exit = state.events[1];
		expect(exit?.type).toBe('function_exit');
		expect(exit && 'durationMs' in exit ? exit.durationMs : undefined).toBeUndefined();
	});

	test('emits measured wall start and throw duration', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				startedAtIso: '2026-09-13T16:00:00.000Z',
				durationMs: 25,
			}),
		);
		expect(state.startedAt).toBe('2026-09-13T16:00:00.000Z');
		expect(state.durationMs).toBe(25);
		expect(state.captureProfile.timings).toBe('partial');
		const thrown = state.events[2];
		expect(thrown?.type === 'function_throw' ? thrown.durationMs : undefined).toBe(25);
	});

	test('preserves throw-time inferred enter metadata', () => {
		const state = mapBrowserRuntimeState(
			snapshot({
				events: [
					{
						type: 'function_enter',
						callId: 1,
						functionId: '3.1',
						timestampMs: 0,
						provenance: 'inferred',
						materialized: 'throw-time',
						argsOmitted: true,
					},
				],
			}),
		);
		expect(state.events[0]).toMatchObject({
			type: 'function_enter',
			provenance: 'inferred',
			capturedAt: 'throw',
			argsOmitted: true,
		});
	});
});
