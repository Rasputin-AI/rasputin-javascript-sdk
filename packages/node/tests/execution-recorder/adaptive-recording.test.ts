import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildNodeProbe } from '../../../../scripts/build-node-probe';
import {
	DEFAULT_FULL_CAPTURE_DURATION_MS,
	sanitizeFullCaptureDurationMs,
} from '../../src/execution-recorder/adaptive-recording-options';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import type { AdaptivePolicySnapshot } from '../../src/execution-recorder/execution-recorder-hooks';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

const enterArgs = (state: ReturnType<typeof errorState>, name: string) => {
	const functionId = state?.functions.find((definition) => definition.name === name)?.functionId;
	const enter = state?.events.find(
		(event) => event.type === 'function_enter' && event.functionId === functionId,
	);
	return enter && enter.type === 'function_enter' ? enter : undefined;
};

describe('adaptive execution recording', () => {
	test('duration sanitization keeps the one-hour default and 1s–7d bounds', () => {
		expect(sanitizeFullCaptureDurationMs(undefined)).toBe(DEFAULT_FULL_CAPTURE_DURATION_MS);
		expect(sanitizeFullCaptureDurationMs(Number.NaN)).toBe(DEFAULT_FULL_CAPTURE_DURATION_MS);
		expect(sanitizeFullCaptureDurationMs(500)).toBe(1_000);
		expect(sanitizeFullCaptureDurationMs(8 * 24 * 60 * 60 * 1000)).toBe(7 * 24 * 60 * 60 * 1000);
	});

	test('alwaysCaptureValues true captures arguments and returns from the start', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			dynamicFullCaptureDurationMs: 1_000,
		});
		const boom = execution.trace('src/jobs.ts:boom', (id: string) => {
			if (id) throw new Error('full-boom');
			return id;
		});
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'full' }, () => boom('usr_1'));
		} catch (error) {
			thrown = error;
		}
		const enter = enterArgs(errorState(execution, thrown), 'boom');
		expect(enter?.args).toEqual(['usr_1']);
		expect(enter?.argsOmitted).toBeUndefined();
		expect(execution.getStats().adaptiveActivations).toBe(0);
		expect(execution.getStats().adaptiveLightExecutions).toBe(0);
	});

	test('enabled false stays a no-op', () => {
		const execution = createExecutionRecorder({ enabled: false });
		const boom = execution.trace('src/jobs.ts:boom', () => {
			throw new Error('off');
		});
		expect(() => runScoped(execution, { kind: 'job', name: 'off' }, () => boom())).toThrow('off');
		expect(execution.getStats().functionCallsObserved).toBe(0);
	});

	test('adaptive without a coordinator records calls and timings without values', () => {
		const execution = createExecutionRecorder({ enabled: true });
		const inner = execution.trace('src/jobs.ts:inner', (payload: { n: number }) => payload.n + 1);
		const outer = execution.trace('src/jobs.ts:outer', (payload: { n: number }) => {
			inner(payload);
			throw new Error('light-boom');
		});
		const live = { n: 1 };
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'checkout' }, () => outer(live));
		} catch (error) {
			thrown = error;
		}
		live.n = 99;
		const state = errorState(execution, thrown);
		expect(state?.captureProfile.functionValues).toBe('none');
		expect(state?.captureProfile.functionBoundaries).toBe('full');
		expect(state?.captureProfile.timings).toBe('full');
		const enter = enterArgs(state, 'outer');
		expect(enter?.argsOmitted).toBe(true);
		expect(enter?.args).toBeUndefined();
		const innerEnter = enterArgs(state, 'inner');
		expect(innerEnter?.parentCallId).toBe(enter?.callId);
		const exit = state?.events.find((event) => event.type === 'function_exit');
		expect(exit && 'returnValue' in exit).toBeFalse();
		const thrownEvent = state?.events.find((event) => event.type === 'function_throw');
		expect(thrownEvent).toMatchObject({
			type: 'function_throw',
			error: { __rasputin_type: 'Error', message: 'light-boom' },
		});
		expect(execution.getStats().serializedValues).toBe(1);
		expect(execution.getStats().adaptiveLightExecutions).toBe(1);
	});

	test('alwaysCaptureValues false records without values until a later matching execution', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: false,
			dynamicFullCaptureDurationMs: 60_000,
		});
		const boom = execution.trace('src/jobs.ts:boom', (id: string) => {
			throw new Error(`boom:${id}`);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => boom('first'));
		} catch {
			// First failure stays light.
		}
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => boom('second'));
		} catch (error) {
			thrown = error;
		}
		expect(enterArgs(errorState(execution, thrown), 'boom')?.args).toEqual(['second']);
		expect(execution.getStats().adaptiveActivations).toBe(1);
	});

	test('a qualifying error activates later matching executions in this process', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			dynamicFullCaptureDurationMs: 60_000,
		});
		const boom = execution.trace('src/jobs.ts:boom', (id: string) => {
			throw new Error(`boom:${id}`);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => boom('first'));
		} catch {
			// First failure stays light.
		}
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => boom('second'));
		} catch (error) {
			thrown = error;
		}
		const enter = enterArgs(errorState(execution, thrown), 'boom');
		expect(enter?.args).toEqual(['second']);
		expect(execution.getStats().adaptiveActivations).toBe(1);
		expect(execution.getStats().adaptiveFullExecutions).toBe(1);
	});

	test('in-flight executions keep the policy frozen at createScope', () => {
		const execution = createExecutionRecorder({ enabled: true });
		const first = execution.createScope({ kind: 'job', name: 'sync' });
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		let firstState: ReturnType<typeof errorState>;
		try {
			first.run(() => fail('a'));
		} catch (error) {
			firstState = execution.getErrorState(first.observeError(error));
		}
		first.finish();
		const firstEnter = enterArgs(firstState, 'fail');
		expect(firstEnter?.argsOmitted).toBe(true);

		let secondThrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('b'));
		} catch (error) {
			secondThrown = error;
		}
		expect(enterArgs(errorState(execution, secondThrown), 'fail')?.args).toEqual(['b']);
	});

	test('an activation after createScope cannot flip an execution before its first call', () => {
		const live = new Map<string, number>();
		const execution = createExecutionRecorder(
			{ enabled: true },
			{ policySnapshot: () => live, nowMs: () => 1_000 },
		);
		const scope = execution.createScope({ kind: 'job', name: 'sync' });
		live.set('job:sync', 1_000 + 60_000);
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		let state: ReturnType<typeof errorState>;
		try {
			scope.run(() => fail('held'));
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(enterArgs(state, 'fail')?.argsOmitted).toBe(true);
	});

	test('an active skipped route does not capture in an inactive final handler', () => {
		const live = new Map<string, number>([['http:GET:/skip/fixed', 2_000]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{ policySnapshot: () => live, nowMs: () => 1_000 },
		);
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		scope.mergeMetadata({ request: { route: '/skip/:id' } });
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		let state: ReturnType<typeof errorState>;
		try {
			scope.run(() => fail('fixed'));
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(enterArgs(state, 'fail')?.argsOmitted).toBe(true);
		expect(enterArgs(state, 'fail')?.args).toBeUndefined();
	});

	test('always-full capture stays on after a route handoff', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
		});
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		scope.mergeMetadata({ request: { route: '/skip/:id' } });
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		let state: ReturnType<typeof errorState>;
		try {
			scope.run(() => fail('fixed'));
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(enterArgs(state, 'fail')?.args).toEqual(['fixed']);
	});

	test('a later route merge can select full from the start-time snapshot', () => {
		const live = new Map<string, number>([['http:GET:/skip/:id', 2_000]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{ policySnapshot: () => live, nowMs: () => 1_000 },
		);
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		scope.mergeMetadata({ request: { route: '/skip/:id' } });
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		let state: ReturnType<typeof errorState>;
		try {
			scope.run(() => fail('fixed'));
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(enterArgs(state, 'fail')?.args).toEqual(['fixed']);
	});

	test('late route merge can select full only from the start-time snapshot', () => {
		const live = new Map<string, number>([['http:GET:/orders/:id', 2_000]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{ policySnapshot: () => live, nowMs: () => 1_000 },
		);
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		live.set('http:GET:/other', 2_000);
		scope.mergeMetadata({ request: { route: '/orders/:id' } });
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		let state: ReturnType<typeof errorState>;
		try {
			scope.run(() => fail('ord_1'));
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(enterArgs(state, 'fail')?.args).toEqual(['ord_1']);
	});

	test('late route merge uses start-time expiry, not merge-time now', () => {
		let now = 1_000;
		const live = new Map<string, number>([['http:GET:/orders/:id', 1_500]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{ policySnapshot: () => live, nowMs: () => now },
		);
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		now = 1_600;
		scope.mergeMetadata({ request: { route: '/orders/:id' } });
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		let state: ReturnType<typeof errorState>;
		try {
			scope.run(() => fail('ord_1'));
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(enterArgs(state, 'fail')?.args).toEqual(['ord_1']);
	});

	test('a call before the route is known still applies the start-time snapshot on merge', () => {
		const live = new Map<string, number>([['http:GET:/orders/:id', 2_000]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{ policySnapshot: () => live, nowMs: () => 1_000 },
		);
		const mw = execution.trace('src/http.ts:mw', () => 'ok');
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		let state: ReturnType<typeof errorState>;
		try {
			scope.run(() => {
				mw();
				scope.mergeMetadata({ request: { route: '/orders/:id' } });
				fail('ord_1');
			});
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(enterArgs(state, 'fail')?.args).toEqual(['ord_1']);
	});

	test('mixed omitted and captured values are labeled selective', () => {
		const live = new Map<string, number>([['http:GET:/orders/:id', 2_000]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{ policySnapshot: () => live, nowMs: () => 1_000 },
		);
		const mw = execution.trace('src/http.ts:mw', () => 'ok');
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		let state: ReturnType<typeof errorState>;
		try {
			scope.run(() => {
				mw();
				scope.mergeMetadata({ request: { route: '/orders/:id' } });
				fail('ord_1');
			});
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(enterArgs(state, 'mw')?.argsOmitted).toBe(true);
		expect(enterArgs(state, 'fail')?.args).toEqual(['ord_1']);
		expect(state?.captureProfile.functionValues).toBe('selective');
	});

	test('caught instrumented throws do not activate', () => {
		const execution = createExecutionRecorder({ enabled: true });
		const inner = execution.trace('src/jobs.ts:inner', () => {
			throw new Error('handled');
		});
		const outer = execution.trace('src/jobs.ts:outer', () => {
			try {
				inner();
			} catch {
				return 'ok';
			}
			return 'ok';
		});
		runScoped(execution, { kind: 'job', name: 'sync' }, () => outer());
		expect(execution.getStats().adaptiveActivations).toBe(0);
		let thrown: unknown;
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('later'));
		} catch (error) {
			thrown = error;
		}
		expect(enterArgs(errorState(execution, thrown), 'fail')?.argsOmitted).toBe(true);
	});

	test('HTTP 4xx does not activate', () => {
		const execution = createExecutionRecorder({ enabled: true });
		const scope = execution.createScope({
			kind: 'http',
			request: { method: 'POST', route: '/login' },
		});
		scope.mergeMetadata({ request: { status: 400 } });
		const err = new Error('bad request');
		scope.observeError(err);
		scope.finish();
		expect(execution.getStats().adaptiveActivations).toBe(0);
	});

	test('incomplete HTTP identity does not activate a method-only key', () => {
		const execution = createExecutionRecorder({ enabled: true });
		const fail = execution.trace('src/http.ts:fail', () => {
			throw new Error('no-route');
		});
		try {
			runScoped(execution, { kind: 'http', request: { method: 'GET' } }, () => fail());
		} catch {
			// Incomplete identity cannot open a window.
		}
		expect(execution.getStats().adaptiveActivations).toBe(0);
	});

	test('runFailed finish activates without observeError', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			dynamicFullCaptureDurationMs: 60_000,
		});
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		const first = execution.createScope({ kind: 'job', name: 'sync' });
		try {
			first.run(() => fail('escaped'));
		} catch {
			// Caller forgot observeError; finish still activates.
		}
		first.finish();
		expect(execution.getStats().adaptiveActivations).toBe(1);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('after'));
		} catch (error) {
			thrown = error;
		}
		expect(enterArgs(errorState(execution, thrown), 'fail')?.args).toEqual(['after']);
	});

	test('expiry returns later executions to light recording', () => {
		let now = 1_000;
		const snapshot: AdaptivePolicySnapshot = new Map();
		const live = snapshot as Map<string, number>;
		const execution = createExecutionRecorder(
			{ enabled: true, dynamicFullCaptureDurationMs: 1_000 },
			{
				nowMs: () => now,
				policySnapshot: () => live,
				onQualifyingFailure: (_metadata, window) => {
					live.set('job:sync', window.expiresAtMs);
				},
			},
		);
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('one'));
		} catch {
			// activate
		}
		now = 1_500;
		let during: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('two'));
		} catch (error) {
			during = error;
		}
		expect(enterArgs(errorState(execution, during), 'fail')?.args).toEqual(['two']);
		now = 2_001;
		let after: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('three'));
		} catch (error) {
			after = error;
		}
		expect(enterArgs(errorState(execution, after), 'fail')?.argsOmitted).toBe(true);
	});

	test('an error during an active window does not extend it', () => {
		let now = 1_000;
		const live = new Map<string, number>();
		const execution = createExecutionRecorder(
			{ enabled: true, dynamicFullCaptureDurationMs: 1_000 },
			{
				nowMs: () => now,
				policySnapshot: () => live,
				onQualifyingFailure: (_metadata, window) => {
					live.set('job:sync', window.expiresAtMs);
				},
			},
		);
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('one'));
		} catch {
			// activate until 2_000
		}
		now = 1_500;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('two'));
		} catch {
			// still inside the original window
		}
		expect(execution.getStats().adaptiveActivations).toBe(1);
		expect(live.get('job:sync')).toBe(2_000);
		now = 2_001;
		let after: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('three'));
		} catch (error) {
			after = error;
		}
		expect(enterArgs(errorState(execution, after), 'fail')?.argsOmitted).toBe(true);
	});

	test('activation is scoped to the matching execution type', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			dynamicFullCaptureDurationMs: 60_000,
		});
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('one'));
		} catch {
			// activate sync only
		}
		let other: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'other' }, () => fail('two'));
		} catch (error) {
			other = error;
		}
		expect(enterArgs(errorState(execution, other), 'fail')?.argsOmitted).toBe(true);
		let matching: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('three'));
		} catch (error) {
			matching = error;
		}
		expect(enterArgs(errorState(execution, matching), 'fail')?.args).toEqual(['three']);
	});

	test('omitted duration uses a one-hour window', () => {
		let now = 1_000;
		const live = new Map<string, number>();
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => now,
				policySnapshot: () => live,
				onQualifyingFailure: (_metadata, window) => {
					live.set('job:sync', window.expiresAtMs);
				},
			},
		);
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('one'));
		} catch {
			// activate
		}
		expect(live.get('job:sync')).toBe(1_000 + DEFAULT_FULL_CAPTURE_DURATION_MS);
		now = 1_000 + DEFAULT_FULL_CAPTURE_DURATION_MS - 1;
		let during: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('two'));
		} catch (error) {
			during = error;
		}
		expect(enterArgs(errorState(execution, during), 'fail')?.args).toEqual(['two']);
		now = 1_000 + DEFAULT_FULL_CAPTURE_DURATION_MS;
		let after: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('three'));
		} catch (error) {
			after = error;
		}
		expect(enterArgs(errorState(execution, after), 'fail')?.argsOmitted).toBe(true);
	});

	test('alwaysCaptureValues true ignores duration and does not activate', () => {
		let now = 1_000;
		const execution = createExecutionRecorder(
			{
				enabled: true,
				alwaysCaptureValues: true,
				dynamicFullCaptureDurationMs: 1_000,
			},
			{ nowMs: () => now },
		);
		const fail = execution.trace('src/jobs.ts:fail', (id: string) => {
			throw new Error(id);
		});
		let first: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('one'));
		} catch (error) {
			first = error;
		}
		expect(enterArgs(errorState(execution, first), 'fail')?.args).toEqual(['one']);
		expect(execution.getStats().adaptiveActivations).toBe(0);
		now = 10_000;
		let later: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => fail('two'));
		} catch (error) {
			later = error;
		}
		expect(enterArgs(errorState(execution, later), 'fail')?.args).toEqual(['two']);
	});
});

describe('adaptive recording on Node and Bun', () => {
	const probe = resolve('packages/node/tests/execution-recorder/adaptive-recording-probe.ts');
	let nodeProbe: string | undefined;

	afterAll(async () => {
		if (!nodeProbe) return;
		try {
			await Bun.file(nodeProbe).unlink();
		} catch {
			// Temp probe leftover is harmless.
		}
	});

	test('light capture omits args on both runtimes', () => {
		nodeProbe = buildNodeProbe(probe, join(tmpdir(), `rasputin-adaptive-probe-${process.pid}.mjs`));
		const runtimes = [process.execPath, 'node'];
		const scripts = [probe, nodeProbe];
		for (let index = 0; index < runtimes.length; index++) {
			const runtime = runtimes[index] as string;
			const script = scripts[index] as string;
			const result = spawnSync(runtime, [script], { encoding: 'utf8' });
			if (result.status !== 0) {
				throw new Error(`${runtime} adaptive probe failed: ${result.stderr || result.stdout}`);
			}
			const marker = result.stdout.indexOf('RASPUTIN_ADAPTIVE');
			if (marker < 0) {
				throw new Error(
					`${runtime} adaptive probe produced no result: ${result.stderr || result.stdout}`,
				);
			}
			const parsed = JSON.parse(result.stdout.slice(marker + 'RASPUTIN_ADAPTIVE'.length)) as {
				argsOmitted?: boolean;
				hasArgs: boolean;
				functionValues?: string;
				serializedValues: number;
			};
			expect(parsed.argsOmitted, runtime).toBe(true);
			expect(parsed.hasArgs, runtime).toBe(false);
			expect(parsed.functionValues, runtime).toBe('none');
			expect(parsed.serializedValues, runtime).toBe(1);
		}
	});
});
