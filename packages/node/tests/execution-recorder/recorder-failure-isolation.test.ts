import { afterEach, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import {
	ExecutionJournal,
	ExecutionJournalPool,
} from '../../src/execution-recorder/execution-journal';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState, observeState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const loadWork = (source: string, fileName: string) => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/execution-recorder/fixtures', fileName),
	});
	if (!transformed) throw new Error('transform failed');
	return new Function(`${transformed.code}; return work;`)() as (...args: unknown[]) => unknown;
};

const invoke = (fn: () => unknown) => {
	try {
		return { kind: 'value' as const, value: fn() };
	} catch (error) {
		return { kind: 'throw' as const, error };
	}
};

describe('recorder failure isolation', () => {
	test('enter/leave/fail/end throws do not change application results', () => {
		const source = `
function work(mode) {
  if (mode === 'throw') throw new Error('app-error');
  return { ok: mode };
}
`;
		const work = loadWork(source, 'fault-lifecycle.js');
		const originalStart = ExecutionJournal.prototype.startCall;
		const originalFinish = ExecutionJournal.prototype.finishCall;
		const originalRelease = ExecutionJournalPool.prototype.release;
		const restore = () => {
			ExecutionJournal.prototype.startCall = originalStart;
			ExecutionJournal.prototype.finishCall = originalFinish;
			ExecutionJournalPool.prototype.release = originalRelease;
		};

		const runBoth = (mode: string, patch: () => void) => {
			patch();
			const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
			const uninstall = installAutomaticExecutionRuntime(execution);
			try {
				const instrumented = invoke(() =>
					runScoped(execution, { kind: 'custom' }, () => work(mode)),
				);
				const plain = invoke(() => work(mode));
				expect(instrumented.kind).toBe(plain.kind);
				if (instrumented.kind === 'value' && plain.kind === 'value') {
					expect(instrumented.value).toEqual(plain.value);
				}
				if (instrumented.kind === 'throw' && plain.kind === 'throw') {
					expect(instrumented.error).toBeInstanceOf(Error);
					expect((instrumented.error as Error).message).toBe((plain.error as Error).message);
				}
			} finally {
				uninstall();
				restore();
			}
		};

		runBoth('ok', () => {
			ExecutionJournal.prototype.startCall = () => {
				throw new Error('enter-fault');
			};
		});
		runBoth('ok', () => {
			ExecutionJournal.prototype.finishCall = () => {
				throw new Error('leave-fault');
			};
		});
		runBoth('throw', () => {
			ExecutionJournal.prototype.finishCall = () => {
				throw new Error('fail-fault');
			};
		});
		runBoth('ok', () => {
			ExecutionJournalPool.prototype.release = () => {
				throw new Error('end-fault');
			};
		});
	});

	test('trace and runFunction keep application results when the journal throws', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const add = execution.trace('src/fault.ts:add', (value: number) => value + 1);
		const originalStart = ExecutionJournal.prototype.startCall;
		const originalReserve = ExecutionJournal.prototype.canStartCall;
		try {
			ExecutionJournal.prototype.startCall = () => {
				throw new Error('trace-enter-fault');
			};
			expect(runScoped(execution, { kind: 'custom' }, () => add(2))).toBe(3);
			ExecutionJournal.prototype.canStartCall = () => {
				throw new Error('run-fn-fault');
			};
			expect(
				runScoped(execution, { kind: 'custom' }, () =>
					execution.runFunction('src/fault.ts:mul', [3], () => 6),
				),
			).toBe(6);
			expect(() =>
				runScoped(execution, { kind: 'custom' }, () => {
					add(1);
					throw new Error('app-error');
				}),
			).toThrow('app-error');
		} finally {
			ExecutionJournal.prototype.startCall = originalStart;
			ExecutionJournal.prototype.canStartCall = originalReserve;
		}
	});

	test('createScope survives hrtime failures', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const original = process.hrtime.bigint.bind(process.hrtime);
		let calls = 0;
		process.hrtime.bigint = () => {
			calls += 1;
			if (calls === 1) throw new Error('hrtime-fault');
			return original();
		};
		try {
			expect(runScoped(execution, { kind: 'custom' }, () => 11)).toBe(11);
			expect(() =>
				runScoped(execution, { kind: 'custom' }, () => {
					throw new Error('app-hrtime');
				}),
			).toThrow('app-hrtime');
		} finally {
			process.hrtime.bigint = original;
		}
	});

	test('AsyncLocalStorage.getStore faults do not replace application results', () => {
		const original = AsyncLocalStorage.prototype.getStore;
		AsyncLocalStorage.prototype.getStore = function getStoreFault() {
			throw new Error('getStore fault');
		};
		try {
			const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
			expect(runScoped(execution, { kind: 'custom' }, () => 21)).toBe(21);
			expect(() =>
				runScoped(execution, { kind: 'custom' }, () => {
					throw new Error('app-error');
				}),
			).toThrow('app-error');
			const add = execution.trace('src/fault.ts:add', (value: number) => value + 1);
			expect(add(3)).toBe(4);
		} finally {
			AsyncLocalStorage.prototype.getStore = original;
		}
	});

	test('H.run isolates ALS.run and restore faults on every handle path', async () => {
		const source = `
let bodies = 0;
async function work(value) {
  bodies += 1;
  await Promise.resolve();
  return value;
}
async function boom(error) {
  bodies += 1;
  await Promise.resolve();
  throw error;
}
function counts() { return bodies; }
`;
		const transformed = transformSource(source, {
			filePath: resolve('packages/node/tests/execution-recorder/fixtures', 'fault-hrun.js'),
		});
		if (!transformed) throw new Error('transform failed');
		const api = new Function(`${transformed.code}; return { work, boom, counts };`)() as {
			work: (value: unknown) => Promise<unknown>;
			boom: (error: unknown) => Promise<never>;
			counts: () => number;
		};
		const originalRun = AsyncLocalStorage.prototype.run;
		const originalEnterWith = AsyncLocalStorage.prototype.enterWith;
		const restore = () => {
			AsyncLocalStorage.prototype.run = originalRun;
			AsyncLocalStorage.prototype.enterWith = originalEnterWith;
		};

		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			const scope = execution.createScope({ kind: 'custom', name: 'hrun' });
			let runCalls = 0;
			AsyncLocalStorage.prototype.run = function (this: unknown, ...args: unknown[]) {
				runCalls += 1;
				if (runCalls === 2) throw new Error('INJECTED: ALS.run');
				return originalRun.apply(this, args as never);
			};
			const beforeAls = api.counts();
			expect(await scope.run(() => api.work(21))).toBe(21);
			expect(api.counts() - beforeAls).toBe(1);
			AsyncLocalStorage.prototype.run = originalRun;

			let enterCalls = 0;
			AsyncLocalStorage.prototype.enterWith = function (this: unknown, ...args: unknown[]) {
				enterCalls += 1;
				if (enterCalls === 2) throw new Error('INJECTED: enterWith');
				return originalEnterWith.apply(this, args as never);
			};
			const beforeEnter = api.counts();
			expect(await scope.run(() => api.work(3))).toBe(3);
			expect(api.counts() - beforeEnter).toBe(1);
			AsyncLocalStorage.prototype.enterWith = originalEnterWith;

			const appError = new Error('customer-reject');
			const beforeReject = api.counts();
			await expect(scope.run(() => api.boom(appError))).rejects.toBe(appError);
			expect(api.counts() - beforeReject).toBe(1);

			const originalRelease = ExecutionJournalPool.prototype.release;
			ExecutionJournalPool.prototype.release = () => {
				throw new Error('INJECTED: cleanup');
			};
			try {
				const beforeCleanup = api.counts();
				expect(await scope.run(() => api.work(9))).toBe(9);
				expect(api.counts() - beforeCleanup).toBe(1);
			} finally {
				ExecutionJournalPool.prototype.release = originalRelease;
			}

			const marker = new Error('marker');
			expect(JSON.stringify(observeState(scope, execution, marker))).not.toContain('INJECTED:');
			expect(await scope.run(() => api.work(1))).toBe(1);
		} finally {
			restore();
			uninstall();
		}
	});

	test('later functions stay healthy after a recorder fault', () => {
		const source = `
function work(value) {
  return value + 1;
}
`;
		const work = loadWork(source, 'fault-recovery.js');
		const original = ExecutionJournal.prototype.startCall;
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		ExecutionJournal.prototype.startCall = () => {
			throw new Error('enter-fault');
		};
		try {
			expect(runScoped(execution, { kind: 'custom' }, () => work(1))).toBe(2);
			ExecutionJournal.prototype.startCall = original;
			let thrown: unknown;
			try {
				runScoped(execution, { kind: 'custom' }, () => {
					work(2);
					throw new Error('later');
				});
			} catch (error) {
				thrown = error;
			}
			expect((thrown as Error).message).toBe('later');
			expect(errorState(execution, thrown)?.events.length).toBeGreaterThan(0);
		} finally {
			ExecutionJournal.prototype.startCall = original;
			uninstall();
		}
	});
});
