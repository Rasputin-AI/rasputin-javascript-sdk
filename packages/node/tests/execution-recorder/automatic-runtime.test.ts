import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { rasputinOmitted } from '@rasputin-ai/core';
import { transformSource } from '@rasputin-ai/instrumentation';
import { encodeFunctionPlan } from '@rasputin-ai/recorder';
import {
	AUTOMATIC_RUNTIME_SYMBOL,
	getAutomaticRuntimeRegistry,
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const plans = [
	encodeFunctionPlan({
		filePath: resolve('packages/node/tests/execution-recorder/math.ts'),
		name: 'add',
		line: 1,
		column: 1,
	}),
] as const;

describe('automatic execution runtime plans', () => {
	test('runs an instrumented callback before any SDK runtime is installed', () => {
		const run = getAutomaticRuntimeRegistry().register(plans);
		expect(run(0, [1, 2], () => 3)).toBe(3);
	});

	test('captures calls after a module runner is created before SDK initialization', () => {
		const run = getAutomaticRuntimeRegistry().register(plans);
		expect(run(0, [4, 5], () => 9)).toBe(9);

		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () =>
				run(0, [4, 5], () => {
					throw new Error('late init');
				}),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();

		expect(errorState(execution, thrown)?.events[0]).toMatchObject({
			type: 'function_enter',
			args: [4, 5],
		});
	});

	test('stops capturing after a runtime is unregistered and resumes for a later client', () => {
		const first = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstallFirst = installAutomaticExecutionRuntime(first);
		const run = getAutomaticRuntimeRegistry().register(plans);

		uninstallFirst();
		expect(run(0, [], () => 1)).toBe(1);
		expect(first.getStats().measuredExecutions).toBe(0);

		const second = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstallSecond = installAutomaticExecutionRuntime(second);
		let thrown: unknown;
		try {
			runScoped(second, { kind: 'custom' }, () =>
				run(0, [], () => {
					throw new Error('second');
				}),
			);
		} catch (error) {
			thrown = error;
		}
		uninstallSecond();

		expect(errorState(second, thrown)?.events).toHaveLength(2);
		expect(errorState(first, thrown)).toBeUndefined();
	});

	test('the most recently installed runtime receives captured calls', () => {
		const first = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const second = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstallFirst = installAutomaticExecutionRuntime(first);
		const uninstallSecond = installAutomaticExecutionRuntime(second);
		const run = getAutomaticRuntimeRegistry().register(plans);

		let thrown: unknown;
		try {
			runScoped(second, { kind: 'custom' }, () =>
				run(0, ['x'], () => {
					throw new Error('active');
				}),
			);
		} catch (error) {
			thrown = error;
		}

		expect(errorState(second, thrown)?.events[0]).toMatchObject({ args: ['x'] });
		expect(errorState(first, thrown)).toBeUndefined();
		uninstallSecond();
		uninstallFirst();
	});

	test('closing the newest runtime restores the previous bound module dispatch', () => {
		const first = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const second = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstallFirst = installAutomaticExecutionRuntime(first);
		const uninstallSecond = installAutomaticExecutionRuntime(second);
		const run = getAutomaticRuntimeRegistry().register(plans);

		uninstallSecond();

		let thrown: unknown;
		try {
			runScoped(first, { kind: 'custom' }, () =>
				run(0, ['restored'], () => {
					throw new Error('first-again');
				}),
			);
		} catch (error) {
			thrown = error;
		}

		expect(errorState(first, thrown)?.events[0]).toMatchObject({ args: ['restored'] });
		expect(errorState(second, thrown)).toBeUndefined();
		uninstallFirst();
	});

	test('closing every runtime makes generated wrappers call the original callback', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const run = getAutomaticRuntimeRegistry().register(plans);
		uninstall();

		expect(() =>
			runScoped(execution, { kind: 'custom' }, () =>
				run(0, [1], () => {
					throw new Error('uninstalled');
				}),
			),
		).toThrow('uninstalled');
		expect(execution.getStats().functionCallsObserved).toBe(0);
	});

	test('prepares each module once per runtime bind and never calls runFunctionPlans', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		let prepareCalls = 0;
		let encodedPlanCalls = 0;
		let preparedCalls = 0;
		const prepareFunctionPlans = execution.prepareFunctionPlans.bind(execution);
		const runFunctionPlans = execution.runFunctionPlans.bind(execution);
		const runPreparedFunction = execution.runPreparedFunction.bind(execution);
		execution.prepareFunctionPlans = (modulePlans) => {
			prepareCalls++;
			return prepareFunctionPlans(modulePlans);
		};
		execution.runFunctionPlans = (modulePlans, planIndex, args, callback, omitValues) => {
			encodedPlanCalls++;
			return runFunctionPlans(modulePlans, planIndex, args, callback, omitValues);
		};
		execution.runPreparedFunction = (plan, args, callback, omitValues) => {
			preparedCalls++;
			return runPreparedFunction(plan, args, callback, omitValues);
		};

		const uninstall = installAutomaticExecutionRuntime(execution);
		const run = getAutomaticRuntimeRegistry().register(plans);
		expect(prepareCalls).toBe(1);

		runScoped(execution, { kind: 'custom' }, () => {
			expect(run(0, [1, 2], () => 3)).toBe(3);
			expect(run(0, [4, 5], () => 9)).toBe(9);
		});

		expect(prepareCalls).toBe(1);
		expect(encodedPlanCalls).toBe(0);
		expect(preparedCalls).toBe(2);
		uninstall();
	});

	test('rebinds prepared plans when the active runtime is replaced or uninstalled', () => {
		const first = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const second = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		let firstPrepares = 0;
		let secondPrepares = 0;
		const firstPrepare = first.prepareFunctionPlans.bind(first);
		const secondPrepare = second.prepareFunctionPlans.bind(second);
		first.prepareFunctionPlans = (modulePlans) => {
			firstPrepares++;
			return firstPrepare(modulePlans);
		};
		second.prepareFunctionPlans = (modulePlans) => {
			secondPrepares++;
			return secondPrepare(modulePlans);
		};

		const uninstallFirst = installAutomaticExecutionRuntime(first);
		const run = getAutomaticRuntimeRegistry().register(plans);
		expect(firstPrepares).toBe(1);
		expect(secondPrepares).toBe(0);

		const uninstallSecond = installAutomaticExecutionRuntime(second);
		expect(secondPrepares).toBe(1);

		uninstallSecond();
		expect(firstPrepares).toBe(2);

		let thrown: unknown;
		try {
			runScoped(first, { kind: 'custom' }, () =>
				run(0, ['rebound'], () => {
					throw new Error('rebound');
				}),
			);
		} catch (error) {
			thrown = error;
		}

		expect(errorState(first, thrown)?.events[0]).toMatchObject({ args: ['rebound'] });
		expect(errorState(second, thrown)).toBeUndefined();
		uninstallFirst();
	});

	test('generated wrappers label captureProfile as automatic', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const run = getAutomaticRuntimeRegistry().register(plans);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () =>
				run(0, [1, 2], () => {
					throw new Error('automatic');
				}),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();

		expect(errorState(execution, thrown)?.captureProfile).toEqual({
			source: 'automatic',
			functionBoundaries: 'full',
			functionValues: 'full',
			timings: 'full',
		});
	});

	test('a v2 runtime without H.run cannot bind a newly transformed module', async () => {
		const v2 = Symbol.for('rasputin.execution.runtime.v2');
		Reflect.set(globalThis, v2, {
			runtimes: [
				{
					bind() {
						throw new Error('v2 must not bind v3 modules');
					},
				},
			],
			modules: [],
			register() {
				throw new Error('v2 must not register v3 modules');
			},
		});
		try {
			expect(AUTOMATIC_RUNTIME_SYMBOL).toBe('rasputin.execution.runtime.v3');
			const transformed = transformSource('async function work(){ return 7 }', {
				filePath: resolve('packages/node/tests/execution-recorder/fixtures', 'runtime-v3.js'),
			});
			if (!transformed) throw new Error('transform failed');
			expect(transformed.code).toContain('rasputin.execution.runtime.v3');
			expect(transformed.code).not.toContain('rasputin.execution.runtime.v2');
			const work = new Function(`${transformed.code}; return work;`)() as () => Promise<number>;
			expect(await work()).toBe(7);
		} finally {
			Reflect.deleteProperty(globalThis, v2);
		}
	});

	test('selective omitValues still reaches the recorder through generated wrappers', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const run = getAutomaticRuntimeRegistry().register(plans);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () =>
				run(
					0,
					[1, 2],
					() => {
						throw new Error('selective');
					},
					true,
				),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();

		const state = errorState(execution, thrown);
		expect(state?.captureProfile).toMatchObject({
			source: 'automatic',
			functionValues: 'selective',
		});
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			args: [rasputinOmitted(), rasputinOmitted()],
		});
	});
});
