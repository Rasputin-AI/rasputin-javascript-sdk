import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createClient } from '@rasputin-ai/core';
import { transformSource } from '@rasputin-ai/instrumentation';
import { installAutomaticExecutionRuntime } from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import type {
	ExecutionRecorderHooks,
	SessionCaptureView,
} from '../../src/execution-recorder/execution-recorder-hooks';
import type {
	ExecutionRecorderOptions,
	ExecutionState,
} from '../../src/execution-recorder/execution-recorder-types';
import {
	createDynamicDurationSampleBuckets,
	DYNAMIC_DURATION_SAMPLE_RESET_MS,
	DYNAMIC_DURATION_SAMPLE_TAIL_AFTER,
	shouldSampleDynamicDuration,
} from '../../src/runtime-timing/dynamic-duration-sampling';
import { errorState, observeState } from '../error-state';
import { runScoped } from '../run-scoped';
import { expectCompleteCallTree } from './normalize-execution-state';

const light = (): ExecutionRecorderOptions => ({
	enabled: true,
	adaptive: { enabled: true },
});

const sampling = (hooks: ExecutionRecorderHooks = {}): ExecutionRecorderHooks => ({
	...hooks,
	durationSampler:
		hooks.durationSampler ??
		createDynamicDurationSampleBuckets({ nowMs: hooks.nowMs ?? (() => Date.now()) }),
});

const sampled = (): ExecutionRecorderOptions => light();

const sampledRecorder = (
	options: ExecutionRecorderOptions = light(),
	hooks?: ExecutionRecorderHooks,
) => createExecutionRecorder(options, sampling(hooks));

const captureThrown = (
	options: ExecutionRecorderOptions,
	run: (execution: ReturnType<typeof createExecutionRecorder>) => unknown,
	hooks?: ExecutionRecorderHooks,
) => {
	const execution = createExecutionRecorder(options, hooks);
	let thrown: unknown;
	try {
		runScoped(execution, { kind: 'job', name: 'sync' }, () => run(execution));
	} catch (error) {
		thrown = error;
	}
	return { execution, thrown, state: errorState(execution, thrown) };
};

const functionId = (state: ExecutionState | undefined, name: string): string => {
	const id = state?.functions.find((definition) => definition.name === name)?.functionId;
	if (!id) throw new Error(`missing function definition for ${name}`);
	return id;
};

const isBoundary = (event: ExecutionState['events'][number]) =>
	event.type === 'function_enter' ||
	event.type === 'function_exit' ||
	event.type === 'function_throw' ||
	event.type === 'function_calls_suppressed';

const measuredTimestamp = (event: object | undefined) =>
	typeof Reflect.get(event ?? {}, 'timestampMs') === 'number';

const measuredDuration = (event: object | undefined) =>
	typeof Reflect.get(event ?? {}, 'durationMs') === 'number';

const enterCallId = (event: ExecutionState['events'][number] | undefined) =>
	event?.type === 'function_enter' ? event.callId : undefined;

const suppressedSampledDurationMs = (event: ExecutionState['events'][number] | undefined) =>
	event?.type === 'function_calls_suppressed' ? Reflect.get(event, 'sampledDurationMs') : undefined;

const productionTimestampsPresent = (state: ExecutionState) =>
	state.events.filter(isBoundary).every(measuredTimestamp);

const skippedCallClocks = (start: number, count: number) => {
	let clocks = 0;
	for (let offset = 0; offset < count; offset++) {
		if (shouldSampleDynamicDuration(start + offset)) continue;
		clocks += 2;
	}
	return clocks;
};

const repeatedChild = (
	execution: ReturnType<typeof createExecutionRecorder>,
	calls: number,
	throwAt?: number,
) => {
	const child = execution.trace('src/sample.ts:child@2:1', (id: number) => {
		if (id === throwAt) throw new Error(`failed-${id}`);
		return id;
	});
	return execution.trace('src/sample.ts:parent@1:1', () => {
		let acc = 0;
		for (let id = 1; id <= calls; id++) acc += child(id);
		if (throwAt === undefined) throw new Error('failed');
		return acc;
	});
};

describe('inactive-adaptive duration sampling', () => {
	test('omitted dynamicDurationSampling times every call', () => {
		const { execution, state } = captureThrown(light(), (runtime) => repeatedChild(runtime, 8)());
		expect(state?.version).toBe(4);
		expect(state?.durationSampling).toBeUndefined();
		expect(state?.captureProfile.timings).toBe('full');
		expect(state && productionTimestampsPresent(state)).toBe(true);
		expect(execution.getStats().repeatedCallsSuppressed).toBe(7);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('false times every call and skips the sampler', () => {
		const { state } = captureThrown(light(), (runtime) => repeatedChild(runtime, 12)());
		expect(state?.durationSampling).toBeUndefined();
		expect(state?.captureProfile.timings).toBe('full');
		expect(state && productionTimestampsPresent(state)).toBe(true);
	});

	test('stores progressive policy when timings are incomplete', () => {
		const { state } = captureThrown(
			sampled(),
			(runtime) => repeatedChild(runtime, 12)(),
			sampling(),
		);
		expect(state?.durationSampling).toEqual({ policy: 'progressive' });
		expect(state?.captureProfile.timings).toBe('partial');
	});

	test('invalid values skip sampling without throwing', () => {
		for (const dynamicDurationSampling of [0, 1, 'true', { enabled: true }, Number.NaN, null]) {
			const adaptive: { enabled: true } = { enabled: true };
			Reflect.set(adaptive, 'dynamicDurationSampling', dynamicDurationSampling);
			const { state } = captureThrown({ enabled: true, adaptive }, (runtime) =>
				repeatedChild(runtime, 12)(),
			);
			expect(state?.durationSampling).toBeUndefined();
			expect(state?.captureProfile.timings).toBe('full');
			expect(state?.version).toBe(4);
		}
	});

	test('a sampled first error keeps runtime_state through the client ingest boundary', async () => {
		const received: Array<{ events?: Array<{ runtime_state?: ExecutionState }> }> = [];
		const runtime = sampledRecorder();
		const client = createClient(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: 'http://127.0.0.1:9',
				moduleUrl: import.meta.url,
			},
			{
				fetch: async (_input, init) => {
					received.push(init?.body ? JSON.parse(String(init.body)) : {});
					return Response.json({ ok: true });
				},
				announceDeploy: false,
				installTransportSignalHandlers: false,
				resolveObservation: (observation) => runtime.getErrorState(observation),
			},
		);
		const scope = runtime.createScope({ kind: 'job', name: 'sync' });
		try {
			scope.run(() => repeatedChild(runtime, 12)());
		} catch (error) {
			client.captureException(error, { observation: scope.observeError(error) });
		} finally {
			scope.finish();
		}
		await client.flush(5_000);
		const state = received
			.flatMap((body) => body.events ?? [])
			.find((event) => event.runtime_state)?.runtime_state;
		expect(state?.version).toBe(4);
		expect(state?.durationSampling).toEqual({ policy: 'progressive' });
		expect(state?.captureProfile.timings).toBe('partial');
		expect(state?.events.length).toBeGreaterThan(0);
		const summary = JSON.parse(JSON.stringify(state)).events.find(
			(event: { sampledDurationCount?: number; suppressedCallCount?: number; type: string }) =>
				event.type === 'function_calls_suppressed',
		);
		expect(summary?.suppressedCallCount).toBe(11);
		expect(summary?.sampledDurationCount).toBe(10);
		expect(summary?.totalDurationMs).toBeUndefined();
		await client.close();
	});

	test('sampled and unsampled nested calls keep ids, parents, and exact counts', () => {
		const { execution, state } = captureThrown(
			{ ...sampled(), maxCapturedCallsPerFunction: 16 },
			(runtime) => {
				const inner = runtime.trace('src/nest.ts:inner@3:1', (value: number) => value + 1);
				const outer = runtime.trace('src/nest.ts:outer@1:1', () => {
					for (let value = 0; value < 12; value++) inner(value);
					throw new Error('nested');
				});
				outer();
			},
			sampling(),
		);
		expect(state?.captureProfile.functionValues).toBe('none');
		expect(state?.captureProfile.functionBoundaries).toBe('full');
		expect(state?.captureProfile.timings).toBe('partial');
		expect(state?.version).toBe(4);
		const outerEnter = state?.events.find(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'outer'),
		);
		const innerEnters = state?.events.filter(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'inner'),
		);
		expect(outerEnter).toMatchObject({ callId: 1 });
		expect(measuredTimestamp(outerEnter)).toBe(true);
		expect(innerEnters).toHaveLength(12);
		expect(innerEnters?.[0]).toMatchObject({ parentCallId: 1 });
		expect(innerEnters?.[11]).toMatchObject({ parentCallId: enterCallId(outerEnter) });
		expect(measuredTimestamp(innerEnters?.[0])).toBe(true);
		expect(measuredTimestamp(innerEnters?.[9])).toBe(true);
		expect(measuredTimestamp(innerEnters?.[10])).toBe(true);
		expect(measuredTimestamp(innerEnters?.[11])).toBe(false);
		expect(execution.getStats().functionCallsObserved).toBe(13);
		expect(execution.getStats().functionCallsCaptured).toBe(13);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('repeated-call summaries keep exact counts and do not invent totalDurationMs', () => {
		const { execution, state } = captureThrown(
			sampled(),
			(runtime) => repeatedChild(runtime, 32)(),
			sampling(),
		);
		expect(execution.getStats().functionCallsObserved).toBe(33);
		expect(execution.getStats().functionCallsCaptured).toBe(2);
		expect(execution.getStats().repeatedCallsSuppressed).toBe(31);
		const childEnters = state?.events.filter(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'child'),
		);
		const summary = state?.events.find((event) => event.type === 'function_calls_suppressed');
		expect(childEnters).toHaveLength(1);
		expect(childEnters?.every(measuredTimestamp)).toBe(true);
		expect(summary).toMatchObject({
			type: 'function_calls_suppressed',
			parentCallId: 1,
			suppressedCallCount: 31,
			sampledDurationCount: 20,
		});
		if (summary?.type === 'function_calls_suppressed') {
			expect(summary.totalDurationMs).toBeUndefined();
			expect(suppressedSampledDurationMs(summary)).toEqual(expect.any(Number));
			expect(summary.timestampMs).toEqual(expect.any(Number));
		}
		expectCompleteCallTree(state?.events ?? []);
	});

	test('unsampled detailed and suppressed throws still keep errors and parents', () => {
		const execution = sampledRecorder();
		const child = execution.trace('src/sample.ts:child@2:1', (id: number) => {
			if (id === 12) throw new Error('failed-12');
			return id;
		});
		for (let id = 1; id <= 11; id++) {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => child(id));
		}
		let detailedThrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => child(12));
		} catch (error) {
			detailedThrown = error;
		}
		const detailed = errorState(execution, detailedThrown);
		const detailedThrow = detailed?.events.find((event) => event.type === 'function_throw');
		expect(detailedThrow).toMatchObject({
			error: expect.objectContaining({ __rasputin_type: 'Error', message: 'failed-12' }),
		});
		expect(measuredTimestamp(detailedThrow)).toBe(false);
		expect(measuredDuration(detailedThrow)).toBe(false);
		const detailedEnter = detailed?.events.find(
			(event) => event.type === 'function_enter' && event.callId === detailedThrow?.callId,
		);
		expect(detailedEnter).toMatchObject({ argsOmitted: true });
		expect(measuredTimestamp(detailedEnter)).toBe(false);

		const suppressed = captureThrown(
			sampled(),
			(runtime) => repeatedChild(runtime, 12, 12)(),
			sampling(),
		);
		expect(
			suppressed.state?.events.find((event) => event.type === 'function_calls_suppressed'),
		).toMatchObject({ suppressedCallCount: 10, sampledDurationCount: 10 });
		const suppressedThrow = suppressed.state?.events.find(
			(event) => event.type === 'function_throw',
		);
		expect(suppressedThrow).toMatchObject({
			error: expect.objectContaining({ __rasputin_type: 'Error', message: 'failed-12' }),
		});
		expect(measuredDuration(suppressedThrow)).toBe(false);
		expectCompleteCallTree(detailed?.events ?? []);
		expectCompleteCallTree(suppressed.state?.events ?? []);
	});

	test('a following matching execution enters full adaptive capture and times every call', () => {
		const execution = sampledRecorder({
			...sampled(),
			adaptive: { enabled: true, fullCaptureDurationMs: 60_000 },
		});
		const boom = execution.trace('src/jobs.ts:boom@1:1', (id: string) => {
			throw new Error(id);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => boom('first'));
		} catch {
			// activate
		}
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => boom('second'));
		} catch (error) {
			thrown = error;
		}
		const state = errorState(execution, thrown);
		expect(state?.version).toBe(4);
		expect(state?.captureProfile.timings).toBe('full');
		expect(state?.captureProfile.functionValues).toBe('full');
		expect(state && productionTimestampsPresent(state)).toBe(true);
		const enter = state?.events.find((event) => event.type === 'function_enter');
		expect(enter).toMatchObject({ args: ['second'] });
		expect(execution.getStats().adaptiveFullExecutions).toBe(1);
	});

	test('session-selected successful recordings bypass the sampler', () => {
		const uploads: Array<{ runtimeState: ExecutionState }> = [];
		const sessions = new Map<string, SessionCaptureView>([
			['job:sync', { sessionId: 's1', expiresAtMs: 2_000 }],
		]);
		let remaining = 1;
		const execution = sampledRecorder(light(), {
			nowMs: () => 1_000,
			sessionCaptureSnapshot: () => sessions,
			consumeSession: (key) => {
				if (key !== 'job:sync' || remaining-- <= 0) return undefined;
				return sessions.get(key);
			},
			onSessionRecording: (payload) => uploads.push(payload),
		});
		const work = execution.trace('src/jobs.ts:work@1:1', (id: string) => id);
		expect(runScoped(execution, { kind: 'job', name: 'sync' }, () => work('ok'))).toBe('ok');
		expect(uploads).toHaveLength(1);
		const state = uploads[0]?.runtimeState;
		expect(state?.version).toBe(4);
		expect(state?.captureProfile.timings).toBe('full');
		expect(state && productionTimestampsPresent(state)).toBe(true);
		expect(state?.events[0]).toMatchObject({ args: ['ok'] });
	});

	test('unresolved identity keeps full timings until eligibility is known', () => {
		const execution = sampledRecorder(
			{ ...sampled(), maxCapturedCallsPerFunction: 16 },
			{ nowMs: () => 1_000 },
		);
		const work = execution.trace('src/http.ts:work@1:1', (id: number) => id);
		const fail = execution.trace('src/http.ts:fail@2:1', () => {
			throw new Error('late');
		});
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		let state: ExecutionState | undefined;
		try {
			scope.run(() => {
				work(1);
				work(2);
				scope.mergeMetadata({ request: { route: '/orders/:id' } });
				for (let id = 3; id <= 14; id++) work(id);
				fail();
			});
		} catch (error) {
			state = observeState(scope, execution, error);
		}
		scope.finish();
		const workEnters = state?.events.filter(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'work'),
		);
		expect(workEnters).toHaveLength(14);
		expect(measuredTimestamp(workEnters?.[0])).toBe(true);
		expect(measuredTimestamp(workEnters?.[1])).toBe(true);
		expect(measuredTimestamp(workEnters?.[2])).toBe(true);
		expect(measuredTimestamp(workEnters?.[11])).toBe(true);
		expect(measuredTimestamp(workEnters?.[12])).toBe(true);
		expect(measuredTimestamp(workEnters?.[13])).toBe(false);
		expect(state?.captureProfile.timings).toBe('partial');
	});

	test('a newly created session does not retroactively select an earlier execution', () => {
		const uploads: unknown[] = [];
		const live = new Map<string, SessionCaptureView>();
		const execution = sampledRecorder(light(), {
			nowMs: () => 1_000,
			sessionCaptureSnapshot: () => live,
			consumeSession: () => live.get('job:sync'),
			onSessionRecording: (payload) => uploads.push(payload),
		});
		const scope = execution.createScope({ kind: 'job', name: 'sync' });
		live.set('job:sync', { sessionId: 's1', expiresAtMs: 2_000 });
		expect(scope.run(() => 'ok')).toBe('ok');
		scope.finish();
		expect(uploads).toHaveLength(0);
	});

	test('in-flight timing decisions stay put after a later full-capture execution exists', async () => {
		const execution = sampledRecorder({
			...sampled(),
			adaptive: { enabled: true, fullCaptureDurationMs: 60_000 },
		});
		const child = execution.trace('src/async.ts:child@2:1', async (id: string) => {
			await Promise.resolve();
			return id;
		});
		const lightScope = execution.createScope({ kind: 'job', name: 'sync' });
		const pending = lightScope.run(async () => {
			await child('held');
			throw new Error('held');
		});
		const boom = execution.trace('src/async.ts:boom@1:1', (id: string) => {
			throw new Error(id);
		});
		try {
			runScoped(execution, { kind: 'job', name: 'other' }, () => boom('activate'));
		} catch {
			// different key cannot flip the in-flight light execution
		}
		let thrown: unknown;
		try {
			await pending;
		} catch (error) {
			thrown = error;
		}
		const state = observeState(lightScope, execution, thrown);
		lightScope.finish();
		expect(state?.captureProfile.functionValues).toBe('none');
		const childEnter = state?.events.find(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'child'),
		);
		expect(measuredTimestamp(childEnter)).toBe(true);
	});

	test('concurrent light and full executions keep independent timing coverage', async () => {
		const live = new Map<string, number>([['job:full', 2_000]]);
		const execution = sampledRecorder(light(), {
			nowMs: () => 1_000,
			policySnapshot: () => live,
		});
		const work = execution.trace('src/conc.ts:work@1:1', async (id: string) => {
			await Promise.resolve();
			if (id === 'light') throw new Error(id);
			return id;
		});
		const [lightState, fullState] = await Promise.all([
			(async () => {
				let thrown: unknown;
				try {
					await runScoped(execution, { kind: 'job', name: 'light' }, () => work('light'));
				} catch (error) {
					thrown = error;
				}
				return errorState(execution, thrown);
			})(),
			(async () => {
				let thrown: unknown;
				try {
					await runScoped(execution, { kind: 'job', name: 'full' }, async () => {
						await work('full');
						throw new Error('full');
					});
				} catch (error) {
					thrown = error;
				}
				return errorState(execution, thrown);
			})(),
		]);
		expect(lightState?.captureProfile.functionValues).toBe('none');
		expect(fullState?.captureProfile.functionValues).toBe('full');
		expect(fullState?.captureProfile.timings).toBe('partial');
		const fullExit = fullState?.events.find((event) => event.type === 'function_exit');
		expect(fullExit).toMatchObject({ returnValue: { __rasputin_type: 'Promise' } });
		expect(measuredDuration(fullExit)).toBe(false);
		expect(
			fullState?.events.filter((event) => event.type === 'function_enter').every(measuredTimestamp),
		).toBe(true);
		expect(fullState?.version).toBe(4);
	});

	test('await and callbacks after parent return keep the entry timing decision', async () => {
		const execution = sampledRecorder();
		const plans = execution.prepareFunctionPlans([
			['rf_parent', 'parent', null, null, 1, 1],
			['rf_child', 'child', null, null, 2, 2],
		]);
		const parentPlan = plans[0];
		const childPlan = plans[1];
		if (!parentPlan || !childPlan) throw new Error('missing plans');
		const marker = new Error('after-parent');
		const scope = execution.createScope({ kind: 'job', name: 'sync' });
		let childHandle: ReturnType<typeof execution.enterPreparedFunction> | undefined;
		scope.run(() => {
			const parent = execution.enterPreparedFunction(parentPlan, []);
			childHandle = execution.enterPreparedFunction(childPlan, [1]);
			childHandle.suspend();
			parent.leave(undefined);
			parent.end();
		});
		await Promise.resolve();
		childHandle?.run(() => {
			childHandle?.fail(marker, [1]);
			childHandle?.end();
		});
		const state = observeState(scope, execution, marker);
		scope.finish();
		const childEnter = state?.events.find(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'child'),
		);
		expect(childEnter).toMatchObject({ parentCallId: 1, argsOmitted: true });
		expect(measuredTimestamp(childEnter)).toBe(true);
		const thrown = state?.events.find((event) => event.type === 'function_throw');
		expect(measuredDuration(thrown)).toBe(true);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('journal capacity, pool reuse, and recorder faults still isolate the app', () => {
		const tight = sampledRecorder({
			...sampled(),
			maxEventsPerExecution: 8,
			maxCapturedCallsPerFunction: 3,
		});
		const child = tight.trace('src/cap.ts:child@2:1', (id: number) => id);
		const handle = tight.trace('src/cap.ts:handle@1:1', () => {
			for (let id = 1; id <= 20; id++) child(id);
			throw new Error('full');
		});
		let thrown: unknown;
		try {
			runScoped(tight, { kind: 'job', name: 'sync' }, handle);
		} catch (error) {
			thrown = error;
		}
		const state = errorState(tight, thrown);
		expect(state?.events.length).toBeLessThanOrEqual(8);
		expect(tight.getStats().truncatedEvents).toBeGreaterThan(0);
		expectCompleteCallTree(state?.events ?? []);

		const pooled = sampledRecorder();
		const ping = pooled.trace('src/pool.ts:ping@1:1', () => 1);
		runScoped(pooled, { kind: 'job', name: 'sync' }, ping);
		runScoped(pooled, { kind: 'job', name: 'sync' }, ping);
		expect(pooled.getStats().successfulExecutionsDiscarded).toBe(2);
		expect(pooled.getStats().journalPoolHits).toBeGreaterThan(0);

		const isolated = sampledRecorder();
		expect(runScoped(isolated, { kind: 'job', name: 'sync' }, () => 9)).toBe(9);
	});

	test('full capture records every duration while the sampler still runs', () => {
		const { state } = captureThrown(
			{ enabled: true },
			(runtime) => repeatedChild(runtime, 12)(),
			sampling(),
		);
		expect(state?.version).toBe(4);
		expect(state?.captureProfile.timings).toBe('full');
		expect(state?.captureProfile.functionValues).toBe('full');
		expect(state && productionTimestampsPresent(state)).toBe(true);
	});

	test('sampling counters persist across executions and stay independent of suppression', () => {
		const execution = sampledRecorder();
		const work = execution.trace('src/persist.ts:work@1:1', (id: number) => {
			if (id === 12) throw new Error('hit');
			return id;
		});
		for (let id = 1; id <= 11; id++) {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => work(id));
		}
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => work(12));
		} catch (error) {
			thrown = error;
		}
		const state = errorState(execution, thrown);
		const enter = state?.events.find((event) => event.type === 'function_enter');
		expect(measuredTimestamp(enter)).toBe(false);
		expect(state?.captureProfile.timings).toBe('none');
		expect(state?.durationSampling).toEqual({ policy: 'progressive' });
	});

	test('plans keep independent counters and sessions do not advance them', () => {
		const uploads: Array<{ runtimeState: ExecutionState }> = [];
		const sessions = new Map<string, SessionCaptureView>([
			['job:sync', { sessionId: 's1', expiresAtMs: 2_000 }],
		]);
		let remaining = 1;
		const execution = sampledRecorder(light(), {
			nowMs: () => 1_000,
			sessionCaptureSnapshot: () => sessions,
			consumeSession: (key) => {
				if (key !== 'job:sync' || remaining-- <= 0) return undefined;
				return sessions.get(key);
			},
			onSessionRecording: (payload) => uploads.push(payload),
		});
		const sampledPlan = execution.trace('src/plans.ts:sampled@1:1', (id: number) => id);
		const other = execution.trace('src/plans.ts:other@2:1', (id: number) => id);
		expect(
			runScoped(execution, { kind: 'job', name: 'sync' }, () => {
				for (let id = 1; id <= 20; id++) sampledPlan(id);
				return other(1);
			}),
		).toBe(1);
		expect(uploads).toHaveLength(1);

		const fail = execution.trace('src/plans.ts:fail@3:1', () => {
			throw new Error('after-session');
		});
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => {
				for (let id = 1; id <= 12; id++) sampledPlan(id);
				other(2);
				fail();
			});
		} catch (error) {
			thrown = error;
		}
		const state = errorState(execution, thrown);
		const sampledEnters = state?.events.filter(
			(event) =>
				event.type === 'function_enter' && event.functionId === functionId(state, 'sampled'),
		);
		const otherEnter = state?.events.find(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'other'),
		);
		expect(sampledEnters).toHaveLength(1);
		expect(measuredTimestamp(sampledEnters?.[0])).toBe(true);
		expect(measuredTimestamp(otherEnter)).toBe(true);
		const summary = state?.events.find((event) => event.type === 'function_calls_suppressed');
		expect(summary).toMatchObject({ suppressedCallCount: 11, sampledDurationCount: 5 });
	});

	test('automatic instrumentation samples the same way as trace()', () => {
		const source = `
function child(id) { return id; }
function parent() {
  for (let id = 1; id <= 12; id++) child(id);
  throw new Error('automatic');
}
`;
		const transformed = transformSource(source, {
			filePath: resolve('packages/node/tests/execution-recorder/fixtures/duration-sample.ts'),
		});
		const api = new Function(`${transformed?.code}; return { child, parent };`)() as {
			parent: () => void;
		};
		const execution = sampledRecorder();
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, api.parent);
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const state = errorState(execution, thrown);
		const childEnters = state?.events.filter(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'child'),
		);
		expect(childEnters).toHaveLength(1);
		expect(childEnters?.every(measuredTimestamp)).toBe(true);
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{
				suppressedCallCount: 11,
				sampledDurationCount: 10,
			},
		);
		expect(state?.durationSampling).toEqual({ policy: 'progressive' });
	});

	test('independent callers keep separate sampling progress', () => {
		const execution = sampledRecorder();
		const child = execution.trace('src/callers.ts:child@3:1', (id: number) => {
			if (id === 0) throw new Error('from-b');
			return id;
		});
		const parentA = execution.trace('src/callers.ts:parentA@1:1', () => {
			for (let id = 1; id <= 11; id++) child(id);
		});
		const parentB = execution.trace('src/callers.ts:parentB@2:1', () => child(0));
		runScoped(execution, { kind: 'job', name: 'sync' }, parentA);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, parentB);
		} catch (error) {
			thrown = error;
		}
		const state = errorState(execution, thrown);
		const childEnter = state?.events.find(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'child'),
		);
		expect(measuredTimestamp(childEnter)).toBe(true);
	});

	test('a repeated enter keeps its caller across suspend', () => {
		const execution = sampledRecorder();
		const plans = execution.prepareFunctionPlans([
			['rf_parent', 'parent', null, null, 1, 1],
			['rf_child', 'child', null, null, 2, 1],
		]);
		const parentPlan = plans[0];
		const childPlan = plans[1];
		if (!parentPlan || !childPlan) throw new Error('missing plans');
		const enterChild = (throwError: boolean) => {
			const parent = execution.enterPreparedFunction(parentPlan, []);
			parent.suspend();
			parent.resume();
			const child = execution.enterPreparedFunction(childPlan, [throwError ? 0 : 1]);
			if (throwError) {
				const error = new Error('after-resume');
				child.fail(error, [0]);
				child.end();
				parent.fail(error);
				parent.end();
				throw error;
			}
			child.leave(1);
			child.end();
			parent.leave(undefined);
			parent.end();
		};
		runScoped(execution, { kind: 'job', name: 'sync' }, () => {
			for (let id = 0; id < 11; id++) enterChild(false);
		});
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => enterChild(true));
		} catch (error) {
			thrown = error;
		}
		const state = errorState(execution, thrown);
		const childEnter = state?.events.find(
			(event) => event.type === 'function_enter' && event.functionId === functionId(state, 'child'),
		);
		expect(measuredTimestamp(childEnter)).toBe(false);
	});

	test('independent execution types keep separate sampling progress', () => {
		const execution = sampledRecorder();
		const work = execution.trace('src/types.ts:work@1:1', (id: number) => {
			if (id === 0) throw new Error('beta');
			return id;
		});
		for (let id = 1; id <= 11; id++) {
			runScoped(execution, { kind: 'job', name: 'alpha' }, () => work(id));
		}
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'beta' }, () => work(0));
		} catch (error) {
			thrown = error;
		}
		const state = errorState(execution, thrown);
		const enter = state?.events.find((event) => event.type === 'function_enter');
		expect(measuredTimestamp(enter)).toBe(true);
	});

	test('hourly reset restarts sampling progress', () => {
		let now = 1_000;
		const execution = sampledRecorder(light(), { nowMs: () => now });
		const work = execution.trace('src/hour.ts:work@1:1', (id: number) => {
			if (id === 0) throw new Error('probe');
			return id;
		});
		for (let id = 1; id <= 11; id++) {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => work(id));
		}
		now += DYNAMIC_DURATION_SAMPLE_RESET_MS;
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => work(0));
		} catch (error) {
			thrown = error;
		}
		const enter = errorState(execution, thrown)?.events.find(
			(event) => event.type === 'function_enter',
		);
		expect(measuredTimestamp(enter)).toBe(true);
		execution.close();
	});
});

const countCallClocks = (
	options: ExecutionRecorderOptions,
	hooks?: Parameters<typeof createExecutionRecorder>[1],
	warmupParentCalls = 0,
) => {
	const execution = createExecutionRecorder(options, hooks);
	const child = execution.trace('src/bench.ts:child@2:1', (n: number) => n);
	const parent = execution.trace('src/bench.ts:parent@1:1', (n: number) => {
		let acc = n | 0;
		for (let i = 0; i < 32; i++) acc = (acc + child((acc + i) | 0)) | 0;
		return acc;
	});
	for (let id = 0; id < warmupParentCalls; id++) {
		runScoped(execution, { kind: 'job', name: 'sync' }, () => parent(id));
	}
	const original = process.hrtime.bigint;
	let clocks = 0;
	process.hrtime.bigint = () => {
		clocks += 1;
		return original.call(process.hrtime);
	};
	try {
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, () => {
				parent(1);
				throw new Error('probe');
			});
		} catch {
			// The thrown probe still records the 33-call body.
		}
		return clocks;
	} finally {
		process.hrtime.bigint = original;
		execution.close();
	}
};

describe('duration-sample clock counts', () => {
	test('unsampled calls skip per-call clocks while full and session timing do not', () => {
		const sessions = new Map<string, SessionCaptureView>([
			['job:sync', { sessionId: 's1', expiresAtMs: 2_000 }],
		]);
		const omitted = countCallClocks(light());
		const disabled = countCallClocks(light());
		const cold = countCallClocks(light(), sampling());
		const warmupParents = Math.ceil(DYNAMIC_DURATION_SAMPLE_TAIL_AFTER / 32);
		const warmed = countCallClocks(light(), sampling(), warmupParents);
		const full = countCallClocks({ enabled: true });
		const session = countCallClocks(
			light(),
			sampling({
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => sessions.get('job:sync'),
				onSessionRecording: () => {},
			}),
		);
		const omittedWarm = countCallClocks(light(), undefined, warmupParents);
		expect(disabled).toBe(omitted);
		expect(omitted - cold).toBe(skippedCallClocks(0, 32));
		expect(omittedWarm - warmed).toBe(
			skippedCallClocks(warmupParents, 1) + skippedCallClocks(warmupParents * 32, 32),
		);
		expect(full).toBe(omitted);
		expect(session).toBeGreaterThanOrEqual(omitted);
	});
});
