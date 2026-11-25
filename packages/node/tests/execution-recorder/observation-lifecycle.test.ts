import { describe, expect, test } from 'bun:test';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { observeState } from '../error-state';

describe('observation lifecycle', () => {
	test('a caught instrumented throw does not retain a successful execution', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxRetainedErrorRecordings: 32,
		});
		const boom = execution.trace('src/caught.ts:boom', () => {
			throw new Error('inner');
		});
		const scope = execution.createScope({ kind: 'job', name: 'caught-ok' });
		const result = scope.run(() => {
			try {
				boom();
			} catch {
				// application handled the throw
			}
			return 'ok';
		});
		scope.finish();
		expect(result).toBe('ok');
		expect(execution.getStats()).toMatchObject({
			errorSnapshots: 0,
			successfulExecutionsDiscarded: 1,
			activeEstimatedBytes: 0,
		});
		expect(execution.getErrorState(scope.observeError(new Error('late')))).toBeUndefined();
		expect(execution.getStats().errorSnapshots).toBe(0);
	});

	test('thousands of caught throws do not exhaust the retained-error budget', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxRetainedErrorRecordings: 32,
		});
		const boom = execution.trace('src/caught.ts:many', (index: number) => {
			throw new Error(`inner-${index}`);
		});
		for (let index = 0; index < 4_000; index++) {
			const scope = execution.createScope({ kind: 'job', name: `ok-${index}` });
			scope.run(() => {
				try {
					boom(index);
				} catch {
					// application handled the throw
				}
				return 'ok';
			});
			scope.finish();
		}
		const failed = execution.createScope({ kind: 'job', name: 'real-failure' });
		try {
			failed.run(() => boom(4_000));
		} catch (error) {
			observeState(failed, execution, error);
		}
		failed.finish();
		expect(execution.getStats()).toMatchObject({
			successfulExecutionsDiscarded: 4_000,
			errorSnapshots: 1,
			activeEstimatedBytes: 0,
		});
		expect(execution.getErrorState(failed.observeError(new Error('again')))?.execution.name).toBe(
			'real-failure',
		);
	});

	test('late observation after a successful discard is exception-only and never B', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const work = execution.trace('src/late.ts:work', (token: string) => token);
		const scopeA = execution.createScope({ kind: 'http', name: 'A' });
		scopeA.run(() => work('A'));
		scopeA.finish();
		const scopeB = execution.createScope({ kind: 'http', name: 'B' });
		scopeB.run(() => work('B'));
		const late = scopeA.observeError(new Error('after-success'));
		expect(execution.getErrorState(late)).toBeUndefined();
		expect(scopeA.getErrorState(late)).toBeUndefined();
		scopeB.finish();
		expect(execution.getStats()).toMatchObject({
			errorSnapshots: 0,
			successfulExecutionsDiscarded: 2,
		});
	});

	test('an uncaught instrumented throw still retains throw-time evidence', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const boom = execution.trace('src/uncaught.ts:boom', (token: string) => {
			throw new Error(token);
		});
		const scope = execution.createScope({ kind: 'job', name: 'uncaught' });
		try {
			scope.run(() => boom('real'));
		} catch (error) {
			const state = observeState(scope, execution, error);
			expect(state?.execution.name).toBe('uncaught');
			expect(state?.events.some((event) => event.type === 'function_throw')).toBe(true);
		}
		scope.finish();
		expect(execution.getStats().errorSnapshots).toBe(1);
	});

	test('caught instrumented throws keep thrown identity, returns, and callback counts', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const inner = new Error('inner');
		const boom = execution.trace('src/identity.ts:boom', () => {
			throw inner;
		});
		const rejected = Promise.reject(inner);
		rejected.catch(() => {});
		let calls = 0;
		const response = new Response('ok', { status: 201 });
		const scope = execution.createScope({ kind: 'http', name: 'identity' });
		const result = await scope.run(async () => {
			calls += 1;
			try {
				boom();
			} catch (caught) {
				expect(caught).toBe(inner);
			}
			expect(scope.run(() => rejected)).toBe(rejected);
			await Promise.resolve();
			return response;
		});
		scope.finish();
		expect(result).toBe(response);
		expect(result.status).toBe(201);
		expect(await result.text()).toBe('ok');
		expect(calls).toBe(1);
		expect(execution.getStats().errorSnapshots).toBe(0);
	});

	test('held successful scopes keep no journal or retained-error slots', () => {
		const counts = [10, 100, 1_000, 10_000] as const;
		for (const count of counts) {
			const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
			const work = execution.trace('src/hold.ts:work', (token: string) => token);
			const scopes = Array.from({ length: count }, (_, index) => {
				const scope = execution.createScope({
					kind: 'http',
					name: `ok-${index}`,
					request: { method: 'GET', route: `/ok/${index}` },
				});
				scope.run(() => work(`payload-${index}`));
				scope.finish();
				return scope;
			});
			const stats = execution.getStats();
			expect(stats.successfulExecutionsDiscarded).toBe(count);
			expect(stats.errorSnapshots).toBe(0);
			expect(stats.activeEstimatedBytes).toBe(0);
			expect(execution.getErrorState(scopes[0]!.observeError(new Error('late')))).toBeUndefined();
			expect(execution.getStats().errorSnapshots).toBe(0);
		}
	});
});
