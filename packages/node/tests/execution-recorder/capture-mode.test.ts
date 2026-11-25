import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { encodeFunctionPlan } from '@rasputin-ai/recorder';
import { resetInstrumentationManifestRegistry } from '../../src/auto-instrumentation/instrumentation-manifest-registry';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetInstrumentationManifestRegistry();
});

const plans = [
	encodeFunctionPlan({
		filePath: resolve('packages/node/tests/execution-recorder/math.ts'),
		name: 'add',
		line: 1,
		column: 1,
	}),
] as const;

const thrownState = (run: (execution: ReturnType<typeof createExecutionRecorder>) => void) => {
	const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
	let thrown: unknown;
	try {
		runScoped(execution, { kind: 'custom', name: 'capture-profile' }, () => run(execution));
	} catch (error) {
		thrown = error;
	}
	return errorState(execution, thrown);
};

describe('runtime captureProfile', () => {
	test('labels a scope with no hooks as scope-only', () => {
		const state = thrownState(() => {
			throw new Error('scope-only');
		});
		expect(state?.captureProfile).toEqual({
			source: 'scope-only',
			functionBoundaries: 'none',
			functionValues: 'none',
			timings: 'none',
		});
		expect(state?.events).toEqual([]);
	});

	test('labels execution.trace() as manual full capture', () => {
		const state = thrownState((execution) => {
			const fail = execution.trace('src/fail.ts:fail@1:1', () => {
				throw new Error('manual');
			});
			fail();
		});
		expect(state?.captureProfile).toEqual({
			source: 'manual',
			functionBoundaries: 'full',
			functionValues: 'full',
			timings: 'full',
		});
		expect(state?.events.length).toBeGreaterThan(0);
	});

	test('labels automatic wrappers as full values', () => {
		const state = thrownState((execution) => {
			execution.runFunctionPlans(plans, 0, [1, 2], () => {
				throw new Error('automatic-full');
			});
		});
		expect(state?.captureProfile).toEqual({
			source: 'automatic',
			functionBoundaries: 'full',
			functionValues: 'full',
			timings: 'full',
		});
		expect(state?.events.length).toBeGreaterThan(0);
	});

	test('labels omitted call values as selective', () => {
		const state = thrownState((execution) => {
			execution.runFunctionPlans(
				plans,
				0,
				[1, 2],
				() => {
					throw new Error('selective');
				},
				true,
			);
		});
		expect(state?.captureProfile).toMatchObject({
			source: 'automatic',
			functionBoundaries: 'full',
			functionValues: 'selective',
			timings: 'full',
		});
	});
});
