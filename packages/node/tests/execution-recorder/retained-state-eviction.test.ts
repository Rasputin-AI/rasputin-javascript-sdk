import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState, observeState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const loadHungModule = () => {
	const source = `
async function hung() {
  await new Promise(() => {});
}
function start() {
  void hung();
  return 'started';
}
function mark(value) {
  return value;
}
`;
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/execution-recorder/fixtures/hung-inflight.js'),
	});
	if (!transformed) throw new Error('transform failed');
	return new Function(`${transformed.code}; return { hung, start, mark };`)() as {
		hung: () => Promise<void>;
		start: () => string;
		mark: (value: number) => number;
	};
};

describe('retained error state', () => {
	test('evicted finished recordings are marked unavailable instead of full', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const boom = execution.trace('src/retain.ts:boom', (index: number) => {
			throw new Error(`e${index}`);
		});
		const errors: unknown[] = [];
		for (let index = 0; index < 40; index++) {
			try {
				runScoped(execution, { kind: 'custom', name: `n${index}` }, () => boom(index));
			} catch (error) {
				errors.push(error);
			}
		}
		const oldest = errorState(execution, errors[0]);
		expect(oldest?.events).toEqual([]);
		expect(oldest?.captureProfile.functionBoundaries).not.toBe('full');
		expect(oldest?.capture?.completeness).toBe('unavailable');
		expect(oldest?.capture?.reason).toBe('retained_state_evicted');
		const newest = errorState(execution, errors[39]);
		expect((newest?.events.length ?? 0) > 0).toBe(true);
		expect(newest?.captureProfile.functionBoundaries).toBe('full');
	});

	test('maxRetainedErrorRecordings is configurable', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxRetainedErrorRecordings: 1,
		});
		const boom = execution.trace('src/retain.ts:cap', (index: number) => {
			throw new Error(`c${index}`);
		});
		const errors: unknown[] = [];
		for (let index = 0; index < 3; index++) {
			try {
				runScoped(execution, { kind: 'custom', name: `c${index}` }, () => boom(index));
			} catch (error) {
				errors.push(error);
			}
		}
		const evicted = errorState(execution, errors[0]);
		expect(evicted === undefined || evicted.capture?.reason === 'retained_state_evicted').toBe(
			true,
		);
		expect(evicted?.execution.name).not.toBe('c2');
		expect(errorState(execution, errors[2])?.captureProfile.functionBoundaries).toBe('full');
	});

	test('active recordings are not evicted under retention pressure', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const boom = execution.trace('src/retain.ts:active', (index: number) => {
			throw new Error(`a${index}`);
		});
		const errors: unknown[] = [];
		const scopes = Array.from({ length: 40 }, (_, index) => {
			const scope = execution.createScope({ kind: 'custom', name: `active-${index}` });
			try {
				scope.run(() => boom(index));
			} catch (error) {
				errors.push(error);
				observeState(scope, execution, error);
			}
			return scope;
		});
		const first = errorState(execution, errors[0]);
		expect((first?.events.length ?? 0) > 0).toBe(true);
		expect(first?.capture?.reason).not.toBe('retained_state_evicted');
		for (const scope of scopes) scope.finish();
	});

	test('finishing after expiry releases budget for a later recording', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxExecutionHoldMs: 15,
			maxActiveMemoryBytes: 32 * 1024,
		});
		const scopes = Array.from({ length: 40 }, (_, index) =>
			execution.createScope({ kind: 'custom', name: `hung-${index}` }),
		);
		await Bun.sleep(40);
		execution.createScope({ kind: 'job', name: 'sweeper' }).finish();
		for (const scope of scopes) scope.finish();
		expect(execution.getStats().activeExecutions).toBe(0);
		expect(execution.getStats().activeEstimatedBytes).toBe(0);

		const late = new Error('late');
		try {
			runScoped(execution, { kind: 'custom', name: 'fresh' }, () => {
				throw late;
			});
		} catch {
			// expected
		}
		const state = errorState(execution, late);
		expect(state).toBeDefined();
		expect(state?.capture?.reason).not.toBe('process_memory_budget');
	});

	test('never-finishing executions release budget so later recordings recover', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxExecutionHoldMs: 5,
			maxActiveMemoryBytes: 32 * 1024,
		});
		const mark = execution.trace('src/retain.ts:mark', (value: number) => value);
		const boom = execution.trace('src/retain.ts:fresh', () => {
			throw new Error('fresh');
		});
		for (let index = 0; index < 80; index++) {
			runScoped(execution, { kind: 'custom', name: `hung-${index}` }, () => {
				mark(index);
				return new Promise(() => {});
			});
		}
		await Bun.sleep(20);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom', name: 'fresh' }, () => boom());
		} catch (error) {
			thrown = error;
		}
		const state = errorState(execution, thrown);
		expect(state?.capture?.reason).not.toBe('process_memory_budget');
		expect((state?.events.length ?? 0) > 0).toBe(true);
		expect(state?.execution.name).toBe('fresh');
	});

	test('finished executions with hung in-flight calls expire without reporting full', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxExecutionHoldMs: 15,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const { start, mark } = loadHungModule();
		const bytesBefore = execution.getStats().activeEstimatedBytes;
		const late = new Error('late');
		const scope = execution.createScope({ kind: 'http', name: 'sse' });
		scope.run(() => {
			mark(1);
			start();
		});
		const lateObservation = scope.observeError(late);
		scope.finish();
		const bytesHeld = execution.getStats().activeEstimatedBytes;
		expect(bytesHeld).toBeGreaterThan(bytesBefore);
		await Bun.sleep(40);
		execution.createScope({ kind: 'job', name: 'sweeper' }).finish();
		const expired = execution.getErrorState(lateObservation);
		expect(expired?.capture?.reason).toBe('long_lived_execution_budget');
		expect(expired?.captureProfile.functionBoundaries).not.toBe('full');
		expect(expired?.captureProfile.timings).not.toBe('full');
		expect(execution.getStats().activeEstimatedBytes).toBeLessThan(bytesHeld);

		const fresh = new Error('fresh');
		try {
			runScoped(execution, { kind: 'custom', name: 'fresh' }, () => {
				mark(2);
				throw fresh;
			});
		} catch {
			// expected
		}
		uninstall();
		const recovered = errorState(execution, fresh);
		expect(recovered?.capture?.reason).not.toBe('process_memory_budget');
		expect(recovered?.captureProfile.functionBoundaries).toBe('full');
		expect((recovered?.events.length ?? 0) > 0).toBe(true);
	});

	test('expiry drops captured input with the rest of the snapshot', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxExecutionHoldMs: 15,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const { start, mark } = loadHungModule();
		const payload = { body: 'x'.repeat(9_900) };
		const late = new Error('late-input');
		const scope = execution.createScope({ kind: 'http', name: 'sse-input' });
		scope.captureInput(payload);
		scope.run(() => {
			mark(1);
			start();
		});
		const lateObservation = scope.observeError(late);
		const held = execution.getErrorState(lateObservation);
		expect(held && 'input' in held).toBe(true);
		scope.finish();
		await Bun.sleep(40);
		execution.createScope({ kind: 'job', name: 'sweeper' }).finish();
		const expired = execution.getErrorState(lateObservation);
		expect(expired?.capture?.reason).toBe('long_lived_execution_budget');
		expect(expired && 'input' in expired).toBe(false);
		expect(execution.getStats().activeEstimatedBytes).toBe(0);
		scope.captureInput({ after: 'expiry' });
		const afterRecapture = execution.getErrorState(lateObservation);
		expect(afterRecapture && 'input' in afterRecapture).toBe(false);
		uninstall();
	});

	test('evicted hung recordings release budget without waiting to settle', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxRetainedErrorRecordings: 2,
			maxActiveMemoryBytes: 64 * 1024,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const { start, mark } = loadHungModule();
		const errors: unknown[] = [];
		const payload = 'x'.repeat(2_000);
		for (let index = 0; index < 6; index++) {
			try {
				runScoped(execution, { kind: 'custom', name: `hung-${index}` }, () => {
					mark(payload.length);
					start();
					throw new Error(`h${index}`);
				});
			} catch (error) {
				errors.push(error);
			}
		}
		const bytesAfterEvict = execution.getStats().activeEstimatedBytes;
		const evicted = errorState(execution, errors[0]);
		expect(evicted === undefined || evicted.capture?.completeness === 'unavailable').toBe(true);
		expect(evicted?.execution.name).not.toBe('healthy');
		const fresh = new Error('healthy');
		try {
			runScoped(execution, { kind: 'custom', name: 'healthy' }, () => {
				mark(1);
				throw fresh;
			});
		} catch {
			// expected
		}
		uninstall();
		const recovered = errorState(execution, fresh);
		expect(recovered?.capture?.reason).not.toBe('process_memory_budget');
		expect(recovered?.captureProfile.functionBoundaries).toBe('full');
		expect(execution.getStats().activeEstimatedBytes).toBeLessThanOrEqual(bytesAfterEvict);
	});

	test('an error thrown after expiry reports unavailable long-lived budget', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxExecutionHoldMs: 15,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const { mark } = loadHungModule();
		const scope = execution.createScope({ kind: 'http', name: 'stream' });
		scope.run(() => {
			mark(1);
		});
		await Bun.sleep(40);
		execution.createScope({ kind: 'job', name: 'sweeper' }).finish();
		const late = new Error('late');
		try {
			scope.run(() => {
				mark(2);
				throw late;
			});
		} catch {
			// expected
		}
		uninstall();
		const state = observeState(scope, execution, late);
		expect(state).toBeDefined();
		expect(state?.capture?.completeness).toBe('unavailable');
		expect(state?.capture?.reason).toBe('long_lived_execution_budget');
		expect(state?.captureProfile.functionBoundaries).not.toBe('full');
		scope.finish();
	});

	test('expiry then settlement recovers budget and reuses journals', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxExecutionHoldMs: 15,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const source = `
const resolvers = [];
async function hung() {
  await new Promise((resolve) => { resolvers.push(resolve); });
}
function start() { void hung(); return 'started'; }
function release() { for (const resolve of resolvers.splice(0)) resolve(); }
function mark(value) { return value; }
`;
		const transformed = transformSource(source, {
			filePath: resolve('packages/node/tests/execution-recorder/fixtures/hung-release.js'),
		});
		if (!transformed) throw new Error('transform failed');
		const mod = new Function(`${transformed.code}; return { start, release, mark };`)() as {
			start: () => string;
			release: () => void;
			mark: (value: number) => number;
		};
		const late = new Error('held');
		const scope = execution.createScope({ kind: 'http', name: 'sse' });
		scope.run(() => {
			mod.mark(1);
			mod.start();
		});
		const heldObservation = scope.observeError(late);
		scope.finish();
		const held = execution.getStats().activeEstimatedBytes;
		const poolBefore = execution.getStats().journalPoolHits;
		await Bun.sleep(40);
		execution.createScope({ kind: 'job', name: 'sweeper' }).finish();
		expect(execution.getErrorState(heldObservation)?.capture?.reason).toBe(
			'long_lived_execution_budget',
		);
		expect(execution.getStats().activeEstimatedBytes).toBeLessThan(held);
		mod.release();
		await Bun.sleep(10);
		const healthy = new Error('after-settle');
		try {
			runScoped(execution, { kind: 'custom', name: 'after' }, () => {
				mod.mark(2);
				throw healthy;
			});
		} catch {
			// expected
		}
		uninstall();
		expect(errorState(execution, healthy)?.captureProfile.functionBoundaries).toBe('full');
		expect(execution.getStats().journalPoolHits).toBeGreaterThanOrEqual(poolBefore);
	});

	test('overlapping hung and healthy executions stay isolated', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxExecutionHoldMs: 15,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const { start, mark } = loadHungModule();
		const hungError = new Error('hung');
		try {
			runScoped(execution, { kind: 'custom', name: 'hung' }, () => {
				mark(1);
				start();
				throw hungError;
			});
		} catch {
			// expected
		}
		await Bun.sleep(40);
		execution.createScope({ kind: 'job', name: 'sweeper' }).finish();
		const healthy = new Error('healthy');
		try {
			runScoped(execution, { kind: 'custom', name: 'healthy' }, () => {
				mark(2);
				throw healthy;
			});
		} catch {
			// expected
		}
		uninstall();
		expect(errorState(execution, hungError)?.capture?.reason).toBe('long_lived_execution_budget');
		expect(errorState(execution, healthy)?.captureProfile.functionBoundaries).toBe('full');
		expect(errorState(execution, healthy)?.execution.name).toBe('healthy');
	});

	test('finished recordings with in-flight calls remain evictable', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const { start } = loadHungModule();
		const errors: unknown[] = [];
		for (let index = 0; index < 40; index++) {
			try {
				runScoped(execution, { kind: 'custom', name: `hung-${index}` }, () => {
					start();
					throw new Error(`h${index}`);
				});
			} catch (error) {
				errors.push(error);
			}
		}
		uninstall();
		const oldest = errorState(execution, errors[0]);
		expect(oldest?.capture?.completeness).toBe('unavailable');
		expect(oldest?.captureProfile.functionBoundaries).not.toBe('full');
	});
});
