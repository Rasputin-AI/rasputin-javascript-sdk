import { describe, expect, test } from 'bun:test';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState, observeState } from '../error-state';
import { runScoped } from '../run-scoped';
import { expectCompleteCallTree, normalizeExecutionState } from './normalize-execution-state';

type CapturedState = NonNullable<
	ReturnType<ReturnType<typeof createExecutionRecorder>['getErrorState']>
>;

const functionId = (state: CapturedState | undefined, name: string): string => {
	const id = state?.functions.find((definition) => definition.name === name)?.functionId;
	if (!id) throw new Error(`missing function definition for ${name}`);
	return id;
};

const eventTypes = (state: CapturedState | undefined) => state?.events.map((event) => event.type);

describe('execution recorder semantics', () => {
	test('nested synchronous calls keep exact ids, parents, args, and returns', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const inner = execution.trace('src/sync.ts:inner@2:1', (value: number) => value + 1);
		const outer = execution.trace('src/sync.ts:outer@1:1', (value: number) => {
			inner(value);
			throw new Error('failed');
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'nested-sync' }, () => outer(10));
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(normalizeExecutionState(state)).toMatchObject({
			version: 4,
			captureProfile: {
				source: 'manual',
				functionBoundaries: 'full',
				functionValues: 'full',
				timings: 'full',
			},
			execution: { kind: 'job', name: 'nested-sync' },
			events: [
				{ type: 'function_enter', callId: 1, args: [10], functionId: functionId(state, 'outer') },
				{
					type: 'function_enter',
					callId: 2,
					parentCallId: 1,
					args: [10],
					functionId: functionId(state, 'inner'),
				},
				{ type: 'function_exit', callId: 2, returnValue: 11 },
				{
					type: 'function_throw',
					callId: 1,
					error: expect.objectContaining({ __rasputin_type: 'Error', message: 'failed' }),
				},
			],
		});
		expectCompleteCallTree(state?.events ?? []);
	});

	test('nested asynchronous calls across await keep parentage and values', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const inner = execution.trace('src/async.ts:inner@2:1', async (value: number) => {
			await Promise.resolve();
			return value + 1;
		});
		const outer = execution.trace('src/async.ts:outer@1:1', async (value: number) => {
			const next = await inner(value);
			if (next > 0) throw new Error('failed');
			return next + 2;
		});

		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'job', name: 'nested-async' }, () => outer(10));
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(eventTypes(state)).toEqual([
			'function_enter',
			'function_enter',
			'function_exit',
			'function_exit',
		]);
		expect(state?.events[1]).toMatchObject({
			type: 'function_enter',
			parentCallId: 1,
			args: [10],
		});
		expect(state?.events[2]).toMatchObject({
			type: 'function_exit',
			callId: 2,
			returnValue: { __rasputin_type: 'Promise' },
		});
		expect(state?.events[3]).toMatchObject({
			type: 'function_exit',
			callId: 1,
			returnValue: { __rasputin_type: 'Promise' },
		});
		expectCompleteCallTree(state?.events ?? []);
	});

	test('concurrent asynchronous branches stay isolated', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const work = execution.trace('src/conc.ts:work@1:1', async (id: string) => {
			await Promise.resolve();
			throw new Error(`failed-${id}`);
		});

		const invoke = async (id: string) => {
			try {
				await runScoped(execution, { kind: 'job', name: id }, () => work(id));
			} catch (error) {
				return errorState(execution, error);
			}
		};

		const [stateA, stateB] = await Promise.all([invoke('a'), invoke('b')]);
		expect(stateA?.execution).toEqual({ kind: 'job', name: 'a' });
		expect(stateB?.execution).toEqual({ kind: 'job', name: 'b' });
		expect(stateA?.events[0]).toMatchObject({ args: ['a'] });
		expect(stateB?.events[0]).toMatchObject({ args: ['b'] });
		expect(stateA?.executionId).not.toBe(stateB?.executionId);
	});

	test('successful captured calls record enter, exit, arguments, and return values', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const add = execution.trace('src/ok.ts:add@1:1', (left: number, right: number) => left + right);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				expect(add(2, 3)).toBe(5);
				throw new Error('failed');
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			callId: 1,
			args: [2, 3],
		});
		expect(state?.events[1]).toMatchObject({
			type: 'function_exit',
			callId: 1,
			returnValue: 5,
		});
		expect(typeof state?.events[1]).toBe('object');
		if (state?.events[1]?.type === 'function_exit') {
			expect(state.events[1].durationMs).toBeGreaterThanOrEqual(0);
			expect(state.events[1].timestampMs).toBeGreaterThanOrEqual(state.events[0]?.timestampMs ?? 0);
		}
	});

	test('captured throws and rejected promises record thrown values', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const failSync = execution.trace('src/throw.ts:failSync@1:1', () => {
			throw new Error('sync-fail');
		});
		const failAsync = execution.trace('src/throw.ts:failAsync@2:1', async () => {
			await Promise.resolve();
			throw new Error('async-fail');
		});

		let syncThrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'sync' }, failSync);
		} catch (error) {
			syncThrown = error;
		}
		const syncState = errorState(execution, syncThrown);
		expect(syncState?.events.at(-1)).toMatchObject({
			type: 'function_throw',
			callId: 1,
			error: expect.objectContaining({ __rasputin_type: 'Error', message: 'sync-fail' }),
		});

		let asyncThrown: unknown;
		try {
			await runScoped(execution, { kind: 'job', name: 'async' }, failAsync);
		} catch (error) {
			asyncThrown = error;
		}
		const asyncState = errorState(execution, asyncThrown);
		expect(asyncState?.events.at(-1)).toMatchObject({
			type: 'function_exit',
			returnValue: { __rasputin_type: 'Promise' },
		});
	});

	test('repeated-call suppression records exact counts and timestamps', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const child = execution.trace('src/rep.ts:child@2:1', (id: number) => id);
		const handle = execution.trace('src/rep.ts:handle@1:1', () => {
			for (let id = 1; id <= 8; id++) child(id);
			throw new Error('failed');
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, handle);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.events.filter((event) => event.type === 'function_enter')).toHaveLength(2);
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{
				functionId: functionId(state, 'child'),
				parentCallId: 1,
				suppressedCallCount: 7,
			},
		);
		expect(execution.getStats().repeatedCallsSuppressed).toBe(7);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('a suppressed call that subsequently throws is fully captured', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const child = execution.trace('src/later.ts:child@2:1', (id: number) => {
			if (id === 5) throw new Error('late');
			return id;
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				for (let id = 1; id <= 5; id++) child(id);
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const failing = state?.events.find(
			(event) => event.type === 'function_enter' && event.args?.[0] === 5,
		);
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{
				suppressedCallCount: 3,
			},
		);
		expect(failing).toMatchObject({ args: [5] });
		expect(
			state?.events.some(
				(event) =>
					event.type === 'function_throw' &&
					failing?.type === 'function_enter' &&
					event.callId === failing.callId,
			),
		).toBeTrue();
		expectCompleteCallTree(state?.events ?? []);
	});

	test('the same function under different parents keeps separate groups when parents alternate', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const child = execution.trace('src/alt.ts:child@3:1', async (id: number) => {
			await Promise.resolve();
			return id;
		});
		const parentA = execution.trace('src/alt.ts:parentA@1:1', async () => {
			for (let id = 1; id <= 4; id++) await child(id);
		});
		const parentB = execution.trace('src/alt.ts:parentB@2:1', async () => {
			for (let id = 1; id <= 4; id++) await child(id);
		});

		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'job' }, async () => {
				await Promise.all([parentA(), parentB()]);
				throw new Error('failed');
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const summaries = state?.events.filter((event) => event.type === 'function_calls_suppressed');
		const parentAId = state?.events.find(
			(event) =>
				event.type === 'function_enter' && event.functionId === functionId(state, 'parentA'),
		);
		const parentBId = state?.events.find(
			(event) =>
				event.type === 'function_enter' && event.functionId === functionId(state, 'parentB'),
		);
		expect(summaries).toHaveLength(2);
		expect(summaries?.map((event) => event.suppressedCallCount).sort()).toEqual([3, 3]);
		expect(new Set(summaries?.map((event) => event.parentCallId))).toEqual(
			new Set([
				parentAId?.type === 'function_enter' ? parentAId.callId : undefined,
				parentBId?.type === 'function_enter' ? parentBId.callId : undefined,
			]),
		);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('source exclusions omit the excluded function and its subtree', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			excludeSources: ['packages/logger/**'],
		});
		const nested = execution.trace('packages/logger/format.ts:format@1:1', () => 'hidden');
		const excluded = execution.trace('packages/logger/info.ts:info@1:1', () => nested());
		const later = execution.trace('apps/api/handler.ts:later@1:1', () => 'visible');
		const handler = execution.trace('apps/api/handler.ts:handler@2:1', () => {
			excluded();
			later();
			throw new Error('failed');
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'http' }, handler);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(
			state?.events
				.filter((event) => event.type === 'function_enter')
				.map((event) => event.functionId),
		).toEqual([functionId(state, 'handler'), functionId(state, 'later')]);
		expect(execution.getStats().functionCallsExcluded).toBe(2);
	});

	test('event-buffer capacity evicts complete pairs and reports dropped counts', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxEventsPerExecution: 6,
		});
		const leaf = execution.trace('src/cap.ts:leaf@2:1', (id: number) => id);
		const fail = execution.trace('src/cap.ts:fail@3:1', () => {
			throw new Error('late');
		});
		const handle = execution.trace('src/cap.ts:handle@1:1', () => {
			for (let id = 0; id < 8; id++) leaf(id);
			fail();
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, handle);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.events.length).toBeLessThanOrEqual(6);
		expect(state?.truncated?.eventsDropped).toBeGreaterThan(0);
		expect(execution.getStats().truncatedEvents).toBe(state?.truncated?.eventsDropped ?? 0);
		expect(state?.events.some((event) => event.type === 'function_throw')).toBeTrue();
		expectCompleteCallTree(state?.events ?? []);
	});

	test('memory-pressure degradation marks the snapshot partial', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxActiveMemoryBytes: 3_000,
		});
		const fail = execution.trace('src/mem.ts:fail@1:1', (payload: string) => {
			throw new Error(`failed-${payload.length}`);
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => fail('x'.repeat(1_000)));
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.capture).toMatchObject({
			completeness: 'partial',
			reason: 'process_memory_budget',
			valuesDropped: 1,
		});
		expect(execution.getStats().partialErrorSnapshots).toBe(1);
	});

	test('sequential captures of a mutated object keep independent snapshots', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 2,
		});
		const inspect = execution.trace(
			'src/mut.ts:inspect@1:1',
			(value: { count: number }) => value.count,
		);
		const input = { count: 1 };

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				inspect(input);
				input.count = 2;
				inspect(input);
				throw new Error('failed');
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const enters = state?.events.filter((event) => event.type === 'function_enter') ?? [];
		expect(enters[0]?.args).toEqual([{ count: 1 }]);
		expect(enters[1]?.args).toEqual([{ count: 2 }]);
	});

	test('getters are never invoked while capturing arguments', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const inspect = execution.trace('src/get.ts:inspect@1:1', (value: object) => value);
		const input: { visible?: string } = {};
		Object.defineProperty(input, 'visible', {
			enumerable: true,
			get() {
				throw new Error('getter must not run');
			},
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				inspect(input);
				throw new Error('failed');
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.events[0]).toMatchObject({
			args: [{ visible: { __rasputin_type: 'accessor' } }],
		});
	});

	test('circular objects are marked without walking forever', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const inspect = execution.trace('src/circ.ts:inspect@1:1', (value: object) => value);
		const circular: { self?: unknown } = {};
		circular.self = circular;

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				inspect(circular);
				throw new Error('failed');
			});
		} catch (error) {
			thrown = error;
		}

		expect(errorState(execution, thrown)?.events[0]).toMatchObject({
			args: [{ self: { __rasputin_type: 'circular' } }],
		});
	});

	test('getErrorState can be called multiple times and after execution completes', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const fail = execution.trace('src/multi.ts:fail@1:1', () => {
			throw new Error('failed');
		});
		const scope = execution.createScope({ kind: 'job', name: 'during' });

		let thrown: unknown;
		try {
			scope.run(fail);
		} catch (error) {
			thrown = error;
		}

		const observation = scope.observeError(thrown);
		const during = scope.getErrorState(observation);
		expect(during?.events).toHaveLength(2);
		scope.finish();
		const after = scope.getErrorState(observation);
		const again = execution.getErrorState(observation);
		expect(after?.execution.name).toBe('during');
		expect(again?.events).toEqual(after?.events);
		expect(normalizeExecutionState(during)?.events).toEqual(normalizeExecutionState(after)?.events);
	});

	test('handled errors stay attached while the execution continues', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const boom = execution.trace('src/handled.ts:boom@2:1', () => {
			throw new Error('handled');
		});
		const later = execution.trace('src/handled.ts:later@3:1', () => 'ok');
		const handle = execution.trace('src/handled.ts:handle@1:1', () => {
			try {
				boom();
			} catch (error) {
				handledError = error;
			}
			later();
			throw new Error('outer');
		});

		let thrown: unknown;
		let handledError: unknown;
		const scope = execution.createScope({ kind: 'job' });
		try {
			scope.run(handle);
		} catch (error) {
			thrown = error;
		}
		const outer = observeState(scope, execution, thrown);
		const handledState = observeState(scope, execution, handledError);
		scope.finish();
		expect(handledState?.events).toEqual(outer?.events);
		expect(eventTypes(outer)).toEqual([
			'function_enter',
			'function_enter',
			'function_throw',
			'function_enter',
			'function_exit',
			'function_throw',
		]);
		const handled = outer?.events.find(
			(event) =>
				event.type === 'function_throw' &&
				typeof event.error === 'object' &&
				event.error !== null &&
				'message' in event.error &&
				event.error.message === 'handled',
		);
		expect(handled).toBeDefined();
	});

	test('every truncation reason appears in captured values', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxDepth: 2,
			maxArrayElements: 2,
			maxObjectKeys: 2,
			maxStringLength: 3,
			redactKeys: ['customSecret'],
		});
		const inspect = execution.trace('src/limits.ts:inspect@1:1', (...values: unknown[]) => values);

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				inspect({ nested: { tooDeep: { keep: true } } }, [1, 2, 3], { a: 1, b: 2, c: 3 }, 'abcd', {
					password: 'hidden',
					customSecret: 'also-hidden',
				});
				throw new Error('failed');
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const args = state?.events[0]?.type === 'function_enter' ? state.events[0].args : undefined;
		expect(args?.[0]).toEqual({
			nested: { tooDeep: { __rasputin_truncated: true, __reason: 'max_depth' } },
		});
		expect(args?.[1]).toEqual([
			1,
			{ __rasputin_truncated: true, __reason: 'max_array_elements', __original_length: 3 },
		]);
		expect(args?.[2]).toEqual({
			a: 1,
			__rasputin_truncated: true,
			__reason: 'max_object_keys',
		});
		expect(args?.[3]).toEqual({
			__rasputin_truncated: true,
			__reason: 'max_string_length',
			__original_length: 4,
			value: 'abc',
		});
		expect(args?.[4]).toEqual({
			password: {
				__rasputin_truncated: true,
				__reason: 'max_string_length',
				__original_length: 6,
				value: 'hid',
			},
			customSecret: {
				__rasputin_truncated: true,
				__reason: 'max_string_length',
				__original_length: 11,
				value: 'als',
			},
		});
	});

	test('getErrorState returns a fresh events array that cannot mutate later snapshots', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const fail = execution.trace('src/mutate.ts:fail@1:1', () => {
			throw new Error('failed');
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, fail);
		} catch (error) {
			thrown = error;
		}

		const first = errorState(execution, thrown);
		expect(first?.events).toHaveLength(2);
		if (first) first.events.length = 0;
		const second = errorState(execution, thrown);
		expect(second?.events).toHaveLength(2);
		expect(first?.events).toHaveLength(0);
	});

	test('a Promise returned from a traced function is not observed after the run finishes', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		let rejectLater!: (error: Error) => void;
		const pending = execution.trace('src/late-async.ts:pending@1:1', () => {
			return new Promise<never>((_, reject) => {
				rejectLater = reject;
			});
		});

		let pendingPromise: Promise<never> | undefined;
		const result = runScoped(execution, { kind: 'job', name: 'fire-forget' }, () => {
			pendingPromise = pending();
			return 'ok';
		});
		expect(result).toBe('ok');
		expect(execution.getStats().successfulExecutionsDiscarded).toBe(1);

		const error = new Error('late reject');
		rejectLater(error);
		await pendingPromise?.catch(() => {});

		expect(errorState(execution, error)).toBeUndefined();
	});

	test('a suppressed Promise that rejects after a successful run is not observed', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 1,
		});
		let rejectLater!: (error: Error) => void;
		const work = execution.trace('src/late-suppressed.ts:work@1:1', (mode: string) => {
			if (mode === 'later') {
				return new Promise<never>((_, reject) => {
					rejectLater = reject;
				});
			}
			return mode;
		});

		let pendingPromise: Promise<never> | undefined;
		runScoped(execution, { kind: 'job' }, () => {
			work('first');
			work('second');
			pendingPromise = work('later') as Promise<never>;
			return 'ok';
		});

		const error = new Error('late suppressed');
		rejectLater(error);
		await pendingPromise?.catch(() => {});

		expect(errorState(execution, error)).toBeUndefined();
	});

	test('excluded-only executions do not acquire a journal', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			excludeSources: ['src/excluded.ts'],
		});
		const hidden = execution.trace('src/excluded.ts:hidden@1:1', () => 'hidden');
		try {
			runScoped(execution, { kind: 'job' }, () => {
				hidden();
				throw new Error('failed');
			});
		} catch {
			// The escaped application error is expected.
		}
		expect(execution.getStats()).toMatchObject({
			journalPoolMisses: 0,
			journalPoolHits: 0,
			functionCallsExcluded: 1,
		});
	});

	test('non-finite maxEventsPerExecution does not prevent the application callback', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxEventsPerExecution: Number.POSITIVE_INFINITY,
		});
		const fail = execution.trace('src/infinite.ts:fail@1:1', () => {
			throw new Error('failed');
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, fail);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(eventTypes(state)).toEqual(['function_enter', 'function_throw']);
		expect(execution.getStats().journalAllocatedCapacity).toBe(1500);
	});

	test('successful executions discard state from getErrorState', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const work = execution.trace('src/ok.ts:work@1:1', () => 'done');
		runScoped(execution, { kind: 'job', name: 'success' }, work);
		expect(errorState(execution, new Error('unrelated'))).toBeUndefined();
		expect(execution.getStats().successfulExecutionsDiscarded).toBe(1);
		expect(execution.getStats().errorSnapshots).toBe(0);
	});

	test('journal pooling and async isolation stay correct across many executions', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const work = execution.trace('src/pool.ts:work@1:1', async (id: number) => {
			await Promise.resolve();
			if (id % 7 === 0) throw new Error(`failed-${id}`);
			return id;
		});

		for (let index = 0; index < 40; index++) {
			try {
				await runScoped(execution, { kind: 'job', name: `job-${index}` }, () => work(index));
			} catch (error) {
				const state = errorState(execution, error);
				expect(state?.events[0]).toMatchObject({ args: [index] });
				expect(errorState(execution, error)?.events).toEqual(state?.events);
			}
		}

		const stats = execution.getStats();
		expect(stats.journalPoolHits + stats.journalPoolMisses).toBeGreaterThan(0);
		expect(stats.journalPoolSize).toBeLessThanOrEqual(8);
		expect(stats.successfulExecutionsDiscarded).toBeGreaterThan(0);
		expect(stats.errorSnapshots).toBeGreaterThan(0);
	});
});
