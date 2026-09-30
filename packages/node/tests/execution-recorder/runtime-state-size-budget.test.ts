import { describe, expect, test } from 'bun:test';
import {
	RASPUTIN_WIRE_TAG,
	type RuntimeExecutionState,
	type RuntimeFunctionDefinition,
} from '@rasputin-ai/core';
import {
	enforceRuntimeStateSizeBudget,
	MAX_RUNTIME_STATE_BYTES,
	runtimeStateEncodedBytes,
} from '../../src/execution-recorder/runtime-state-size-budget';

const definition: RuntimeFunctionDefinition = {
	functionId: 'fn_large',
	name: 'large',
	source: { packageRelativePath: 'src/large.ts', line: 1, column: 1 },
};

const unavailableMarker = [RASPUTIN_WIRE_TAG, 'unavailable', 'runtime_state_size_budget'];

const stateWith = ({
	argument = 'argument',
	returnValue = 'return',
}: {
	argument?: unknown;
	returnValue?: unknown;
} = {}): RuntimeExecutionState => ({
	version: 4,
	captureProfile: {
		source: 'automatic',
		functionBoundaries: 'full',
		functionValues: 'full',
		timings: 'full',
	},
	executionId: 'execution-1',
	startedAt: '2026-09-07T00:00:00.000Z',
	durationMs: 12.5,
	recorder: { inlineWallTimeMs: 1.25 },
	execution: { kind: 'http', request: { method: 'POST', route: '/large', status: 500 } },
	functions: [definition],
	events: [
		{
			type: 'function_enter',
			functionId: definition.functionId,
			callId: 1,
			timestampMs: 1,
			args: [argument],
		},
		{
			type: 'function_exit',
			callId: 1,
			timestampMs: 2,
			durationMs: 1,
			returnValue,
		},
	],
});

describe('runtime-state aggregate size budget', () => {
	test('leaves states below the size limit unchanged', () => {
		const state = stateWith();
		const bounded = enforceRuntimeStateSizeBudget(state);
		expect(bounded).toBe(state);
		expect(bounded.truncated).toBeUndefined();
	});

	test('replaces captured values with unavailable markers before dropping call history', () => {
		const state = stateWith({
			argument: 'a'.repeat(300 * 1024),
			returnValue: 'r'.repeat(8 * 1024),
		});
		const bounded = enforceRuntimeStateSizeBudget(state);

		expect(runtimeStateEncodedBytes(bounded)).toBeLessThanOrEqual(MAX_RUNTIME_STATE_BYTES);
		expect(bounded.truncated?.size?.maximumBytes).toBe(MAX_RUNTIME_STATE_BYTES);
		expect(bounded.events.map((event) => event.type)).toEqual(['function_enter', 'function_exit']);
		expect(bounded.captureProfile.functionBoundaries).toBe('full');
		expect(bounded.captureProfile.timings).toBe('full');
		expect(bounded.captureProfile.functionValues).toBe('selective');
		const enter = bounded.events[0];
		const exit = bounded.events[1];
		expect(enter?.type).toBe('function_enter');
		expect(exit?.type).toBe('function_exit');
		if (enter?.type === 'function_enter') {
			expect(enter.args?.[0]).toEqual(unavailableMarker);
		}
		if (exit?.type === 'function_exit') {
			expect(exit.returnValue).toEqual(unavailableMarker);
		}
		expect(bounded.truncated?.size?.eventValuesDropped).toBe(2);
		expect(bounded.truncated?.size?.finalBytes).toBe(runtimeStateEncodedBytes(bounded));
	});

	test('has a final bounded metadata-only fallback for pathological metadata', () => {
		const state = stateWith();
		state.executionId = 'e'.repeat(200_000);
		state.execution.name = 'n'.repeat(200_000);
		state.functions = Array.from({ length: 200 }, (_, index) => ({
			...definition,
			functionId: `fn_${index}_${'f'.repeat(1_000)}`,
			name: `name_${index}_${'n'.repeat(1_000)}`,
		}));
		const bounded = enforceRuntimeStateSizeBudget(state);

		expect(runtimeStateEncodedBytes(bounded)).toBeLessThanOrEqual(MAX_RUNTIME_STATE_BYTES);
		expect(bounded.events).toEqual([]);
		expect(bounded.functions).toEqual([]);
		expect(bounded.captureProfile.functionValues).toBe('none');
		expect(bounded.truncated?.size?.eventsDropped).toBeGreaterThan(0);
		expect(bounded.truncated?.size?.functionDefinitionsDropped).toBe(200);
	});

	test('counts UTF-8 bytes rather than JavaScript characters', () => {
		const argument = '🚀'.repeat(80_000);
		const state = stateWith({ argument });
		const bounded = enforceRuntimeStateSizeBudget(state);
		expect(bounded.truncated?.size?.originalBytes).toBe(
			Buffer.byteLength(JSON.stringify(state), 'utf8'),
		);
		expect(bounded.truncated?.size?.originalBytes).toBeGreaterThan(argument.length);
		expect(runtimeStateEncodedBytes(bounded)).toBeLessThanOrEqual(MAX_RUNTIME_STATE_BYTES);
	});
});
