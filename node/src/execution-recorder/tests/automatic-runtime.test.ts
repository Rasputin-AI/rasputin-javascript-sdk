import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
	getAutomaticRuntimeRegistry,
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../automatic-runtime';
import { createExecutionRecorder } from '../execution-recorder';
import { encodeFunctionPlan } from '../function-plan';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const plans = [
	encodeFunctionPlan({
		filePath: resolve('node/src/execution-recorder/tests/math.ts'),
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

		const execution = createExecutionRecorder({ enabled: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			execution.run({ kind: 'custom' }, () =>
				run(0, [4, 5], () => {
					throw new Error('late init');
				}),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();

		expect(execution.getErrorState(thrown)?.events[0]).toMatchObject({
			type: 'function_enter',
			args: [4, 5],
		});
	});

	test('stops capturing after a runtime is unregistered and resumes for a later client', () => {
		const first = createExecutionRecorder({ enabled: true });
		const uninstallFirst = installAutomaticExecutionRuntime(first);
		const run = getAutomaticRuntimeRegistry().register(plans);

		uninstallFirst();
		expect(run(0, [], () => 1)).toBe(1);
		expect(first.getStats().measuredExecutions).toBe(0);

		const second = createExecutionRecorder({ enabled: true });
		const uninstallSecond = installAutomaticExecutionRuntime(second);
		let thrown: unknown;
		try {
			second.run({ kind: 'custom' }, () =>
				run(0, [], () => {
					throw new Error('second');
				}),
			);
		} catch (error) {
			thrown = error;
		}
		uninstallSecond();

		expect(second.getErrorState(thrown)?.events).toHaveLength(2);
		expect(first.getErrorState(thrown)).toBeUndefined();
	});

	test('the most recently installed runtime receives captured calls', () => {
		const first = createExecutionRecorder({ enabled: true });
		const second = createExecutionRecorder({ enabled: true });
		const uninstallFirst = installAutomaticExecutionRuntime(first);
		const uninstallSecond = installAutomaticExecutionRuntime(second);
		const run = getAutomaticRuntimeRegistry().register(plans);

		let thrown: unknown;
		try {
			second.run({ kind: 'custom' }, () =>
				run(0, ['x'], () => {
					throw new Error('active');
				}),
			);
		} catch (error) {
			thrown = error;
		}

		expect(second.getErrorState(thrown)?.events[0]).toMatchObject({ args: ['x'] });
		expect(first.getErrorState(thrown)).toBeUndefined();
		uninstallSecond();
		uninstallFirst();
	});

	test('closing the newest runtime restores the previous bound module dispatch', () => {
		const first = createExecutionRecorder({ enabled: true });
		const second = createExecutionRecorder({ enabled: true });
		const uninstallFirst = installAutomaticExecutionRuntime(first);
		const uninstallSecond = installAutomaticExecutionRuntime(second);
		const run = getAutomaticRuntimeRegistry().register(plans);

		uninstallSecond();

		let thrown: unknown;
		try {
			first.run({ kind: 'custom' }, () =>
				run(0, ['restored'], () => {
					throw new Error('first-again');
				}),
			);
		} catch (error) {
			thrown = error;
		}

		expect(first.getErrorState(thrown)?.events[0]).toMatchObject({ args: ['restored'] });
		expect(second.getErrorState(thrown)).toBeUndefined();
		uninstallFirst();
	});

	test('closing every runtime makes generated wrappers call the original callback', () => {
		const execution = createExecutionRecorder({ enabled: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const run = getAutomaticRuntimeRegistry().register(plans);
		uninstall();

		expect(() =>
			execution.run({ kind: 'custom' }, () =>
				run(0, [1], () => {
					throw new Error('uninstalled');
				}),
			),
		).toThrow('uninstalled');
		expect(execution.getStats().functionCallsObserved).toBe(0);
	});
});
