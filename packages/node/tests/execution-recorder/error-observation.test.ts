import { describe, expect, test } from 'bun:test';
import { inertErrorObservation } from '../../src/execution-recorder/error-observation';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { observeState } from '../error-state';

describe('error observation ownership', () => {
	test('an observation from recorder A cannot resolve in recorder B', () => {
		const first = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const second = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const error = new Error('shared');
		const scope = first.createScope({ kind: 'custom', name: 'A' });
		const observation = scope.observeError(error);
		scope.finish();
		expect(first.getErrorState(observation)?.execution.name).toBe('A');
		expect(second.getErrorState(observation)).toBeUndefined();
	});

	test('a forged or inert observation never selects another execution', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom', name: 'live' });
		scope.observeError(new Error('owned'));
		scope.finish();
		expect(execution.getErrorState(inertErrorObservation())).toBeUndefined();
		expect(execution.getErrorState(Object.freeze(Object.create(null)))).toBeUndefined();
	});

	test('the same Error observed in A and B stays independent', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const error = new Error('reused');
		const boom = execution.trace('src/reuse.ts:boom', () => {
			throw error;
		});
		const scopeA = execution.createScope({ kind: 'http', name: 'A' });
		try {
			scopeA.run(boom);
		} catch {
			// expected
		}
		const observationA = scopeA.observeError(error);
		scopeA.finish();
		const scopeB = execution.createScope({ kind: 'http', name: 'B' });
		try {
			scopeB.run(boom);
		} catch {
			// expected
		}
		const observationB = scopeB.observeError(error);
		scopeB.finish();
		expect(execution.getErrorState(observationA)?.execution.name).toBe('A');
		expect(execution.getErrorState(observationB)?.execution.name).toBe('B');
		expect(execution.getErrorState(observationA)?.executionId).not.toBe(
			execution.getErrorState(observationB)?.executionId,
		);
	});

	test('primitive throws need an explicit observation and never share globally', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const fail = execution.trace('src/primitive.ts:fail', () => {
			throw 'failed';
		});
		const scopeA = execution.createScope({ kind: 'custom', name: 'A' });
		try {
			scopeA.run(fail);
		} catch {
			// expected
		}
		const observationA = scopeA.observeError('failed');
		scopeA.finish();
		const scopeB = execution.createScope({ kind: 'custom', name: 'B' });
		try {
			scopeB.run(fail);
		} catch {
			// expected
		}
		const observationB = scopeB.observeError('failed');
		scopeB.finish();
		expect(execution.getErrorState(observationA)?.execution.name).toBe('A');
		expect(execution.getErrorState(observationB)?.execution.name).toBe('B');
	});

	test('delayed observation reporting never selects a later execution', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scopeA = execution.createScope({ kind: 'job', name: 'A' });
		const observationA = scopeA.observeError(new Error('late'));
		scopeA.finish();
		const scopeB = execution.createScope({ kind: 'job', name: 'B' });
		scopeB.run(() => 'ok');
		expect(execution.getErrorState(observationA)?.execution.name).toBe('A');
		scopeB.finish();
	});

	test('an evicted observation does not resolve to a newer recording', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxRetainedErrorRecordings: 1,
		});
		const boom = execution.trace('src/evict.ts:boom', (name: string) => {
			throw new Error(name);
		});
		const scopeA = execution.createScope({ kind: 'custom', name: 'A' });
		try {
			scopeA.run(() => boom('A'));
		} catch (error) {
			observeState(scopeA, execution, error);
		}
		const observationA = scopeA.observeError(new Error('keep-A'));
		scopeA.finish();
		const scopeB = execution.createScope({ kind: 'custom', name: 'B' });
		try {
			scopeB.run(() => boom('B'));
		} catch (error) {
			observeState(scopeB, execution, error);
		}
		scopeB.finish();
		const recovered = execution.getErrorState(observationA);
		const newest = observeState(scopeB, execution, new Error('B-again'));
		expect(recovered?.execution.name).not.toBe('B');
		if (recovered) {
			expect(recovered.executionId).not.toBe(newest?.executionId);
		}
	});

	test('observing after a successful discard does not resurrect runtime evidence', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const work = execution.trace('src/success.ts:work', () => 'ok');
		const scopeA = execution.createScope({ kind: 'custom', name: 'A' });
		scopeA.run(work);
		scopeA.finish();
		const scopeB = execution.createScope({ kind: 'custom', name: 'B' });
		scopeB.run(work);
		const late = scopeA.observeError(new Error('after-success'));
		expect(execution.getErrorState(late)).toBeUndefined();
		expect(scopeA.getErrorState(late)).toBeUndefined();
		scopeB.finish();
		expect(execution.getStats().errorSnapshots).toBe(0);
	});

	test('capture metadata does not relabel the underlying recording', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({
			kind: 'http',
			name: 'checkout',
			request: { method: 'GET', route: '/original' },
		});
		const observation = scope.observeError(new Error('boom'));
		scope.finish();
		const first = execution.getErrorState(observation);
		const second = execution.getErrorState(observation);
		expect(first?.execution.request?.route).toBe('/original');
		expect(second?.execution.request?.route).toBe('/original');
		expect(first?.execution.name).toBe('checkout');
	});
});
