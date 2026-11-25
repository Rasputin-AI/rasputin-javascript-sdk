import { describe, expect, test } from 'bun:test';
import type { EncodedFunctionPlan } from '@rasputin-ai/recorder';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState, observeState } from '../error-state';
import { runScoped } from '../run-scoped';

describe('runtime store invariant', () => {
	test('a missed resume drops the call tree and disables the plan', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const plans = execution.prepareFunctionPlans([
			['rf_invariant', 'broken', null, null, 1, 1],
		] satisfies EncodedFunctionPlan[]);
		const plan = plans[0];
		if (!plan) throw new Error('missing plan');
		const marker = new Error('invariant');
		const scope = execution.createScope({ kind: 'custom' });
		scope.run(() => {
			const handle = execution.enterPreparedFunction(plan, []);
			handle.suspend(0);
			handle.end();
		});
		const state = observeState(scope, execution, marker);
		scope.finish();
		expect(execution.getStats().attributionDegradations).toBeGreaterThan(0);
		expect(plan.disabled).toBe(true);
		expect(state?.events).toEqual([]);
		expect(state?.capture?.reason).toBe('attribution_invariant');
		const later = execution.createScope({ kind: 'custom' });
		const laterError = new Error('later');
		later.run(() => {
			const handle = execution.enterPreparedFunction(plan, []);
			expect(handle.leave(9)).toBe(9);
		});
		const laterState = observeState(later, execution, laterError);
		later.finish();
		expect(laterState?.capture?.completeness).toBe('partial');
		expect(laterState?.capture?.reason).toBe('plan_disabled_after_attribution_invariant');
		expect(laterState?.captureProfile.functionBoundaries).not.toBe('full');
		expect(laterState?.events).toEqual([]);

		const healthyPlan = execution.prepareFunctionPlans([
			['rf_healthy', 'ok', null, null, 2, 2],
		] satisfies EncodedFunctionPlan[])[0];
		if (!healthyPlan) throw new Error('missing healthy plan');
		const untouchedError = new Error('untouched');
		try {
			runScoped(execution, { kind: 'custom' }, () =>
				execution.runPreparedFunction(healthyPlan, [], () => {
					throw untouchedError;
				}),
			);
		} catch (error) {
			expect(error).toBe(untouchedError);
		}
		const untouchedState = errorState(execution, untouchedError);
		expect(untouchedState?.capture?.reason).not.toBe('plan_disabled_after_attribution_invariant');
		expect(untouchedState?.captureProfile.functionBoundaries).toBe('full');
	});
});
