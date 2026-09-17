import { describe, expect, test } from 'bun:test';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState, observeState } from '../error-state';
import { runScoped } from '../run-scoped';

type CapturedState = NonNullable<
	ReturnType<ReturnType<typeof createExecutionRecorder>['getErrorState']>
>;

const functionId = (state: CapturedState | undefined, name: string): string => {
	const id = state?.functions.find((definition) => definition.name === name)?.functionId;
	expect(id, `missing function definition for ${name}`).toBeDefined();
	return id as string;
};

const expectCompleteCallTree = (
	events: NonNullable<
		ReturnType<ReturnType<typeof createExecutionRecorder>['getErrorState']>
	>['events'],
) => {
	const enters = new Map(
		events.filter((event) => event.type === 'function_enter').map((event) => [event.callId, event]),
	);
	for (const event of events) {
		if (event.type === 'function_exit' || event.type === 'function_throw') {
			expect(enters.has(event.callId)).toBeTrue();
		}
		if (
			(event.type === 'function_enter' || event.type === 'function_calls_suppressed') &&
			event.parentCallId !== undefined
		) {
			expect(enters.has(event.parentCallId)).toBeTrue();
		}
	}
};

describe('execution recorder', () => {
	test('captures nested async calls on the error that escaped the execution', async () => {
		process.env.RASPUTIN_RECORDER_PHASE_TIMING = '1';
		const execution = createExecutionRecorder({ enabled: true });
		const getUser = execution.trace('src/users.ts:getUser', async (id: string) => {
			await Promise.resolve();
			return { id, currency: 'EUR' };
		});
		const checkout = execution.trace('src/checkout.ts:checkout', async (id: string) => {
			await getUser(id);
			throw new Error('checkout failed');
		});

		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'job', name: 'checkout' }, () => checkout('usr_8421'));
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.execution).toEqual({ kind: 'job', name: 'checkout' });
		expect(state?.recorder?.inlineWallTimeMs).toBeGreaterThan(0);
		expect(Number.isFinite(state?.recorder?.inlineWallTimeMs)).toBeTrue();
		expect(state?.events).toMatchObject([
			{ type: 'function_enter', functionId: functionId(state, 'checkout'), args: ['usr_8421'] },
			{
				type: 'function_enter',
				functionId: functionId(state, 'getUser'),
				args: ['usr_8421'],
				parentCallId: 1,
			},
			{ type: 'function_exit', callId: 2, returnValue: { __rasputin_type: 'Promise' } },
			{ type: 'function_exit', callId: 1, returnValue: { __rasputin_type: 'Promise' } },
		]);
		delete process.env.RASPUTIN_RECORDER_PHASE_TIMING;
	});

	test('keeps concurrent executions isolated', async () => {
		const execution = createExecutionRecorder({ enabled: true });
		const fail = execution.trace('src/jobs.ts:fail', async (id: string) => {
			await new Promise((resolve) => setTimeout(resolve, id === 'slow' ? 10 : 1));
			throw new Error(`failed-${id}`);
		});

		const invoke = async (id: string) => {
			try {
				await runScoped(execution, { kind: 'job', name: id }, () => fail(id));
			} catch (error) {
				return errorState(execution, error);
			}
		};
		const states = await Promise.all([invoke('slow'), invoke('fast')]);
		expect(new Set(states.map((state) => state?.executionId)).size).toBe(2);
		const capturedIds = states
			.flatMap((state) => state?.events.filter((event) => event.type === 'function_enter') ?? [])
			.map((event) => event.args?.[0])
			.sort();
		expect(capturedIds).toEqual(['fast', 'slow']);
	});

	test('retains late failures as complete call pairs and reports truncation', () => {
		const execution = createExecutionRecorder({ enabled: true, maxEventsPerExecution: 3 });
		const first = execution.trace('src/jobs.ts:first', () => 'ok');
		const fail = execution.trace('src/jobs.ts:fail', () => {
			throw new Error('failed late');
		});
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'bounded-job' }, () => {
				first();
				fail();
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.events).toHaveLength(2);
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			functionId: functionId(state, 'fail'),
			callId: 2,
		});
		expect(state?.events.at(-1)).toMatchObject({ type: 'function_throw', callId: 2 });
		expect(state?.truncated).toEqual({ eventsDropped: 2 });
		expect(execution.getStats().truncatedEvents).toBe(2);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('keeps a complete bounded tree through 500 nested throwing calls', () => {
		const execution = createExecutionRecorder({ enabled: true, maxEventsPerExecution: 50 });
		let invoke: () => never = () => {
			throw new Error('deep failure');
		};
		for (let depth = 499; depth >= 0; depth--) {
			const child = invoke;
			invoke = execution.trace(`src/deep.ts:level${depth}`, () => child());
		}

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom', name: 'deep-500' }, invoke);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.events).toHaveLength(50);
		expect(state?.events.filter((event) => event.type === 'function_enter')).toHaveLength(25);
		expect(state?.events.filter((event) => event.type === 'function_throw')).toHaveLength(25);
		expect(state?.truncated?.eventsDropped).toBe(950);
		const thrownEvents = state?.events.filter((event) => event.type === 'function_throw') ?? [];
		expect(
			thrownEvents.filter(
				(event) =>
					event.error &&
					typeof event.error === 'object' &&
					(event.error as { __rasputin_type?: string }).__rasputin_type === 'ErrorReference',
			),
		).toHaveLength(24);
		expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThan(60_000);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('evicts old completed leaves instead of orphaning a late failing call', () => {
		const execution = createExecutionRecorder({ enabled: true, maxEventsPerExecution: 10 });
		const completed = Array.from({ length: 20 }, (_, index) =>
			execution.trace(`src/late.ts:completed${index}`, () => index),
		);
		const fail = execution.trace('src/late.ts:fail', () => {
			throw new Error('late failure');
		});
		const handler = execution.trace('src/late.ts:handler', () => {
			for (const call of completed) call();
			fail();
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom', name: 'late-failure' }, handler);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const failId = functionId(state, 'fail');
		expect(state?.events.length).toBeLessThanOrEqual(10);
		expect(
			state?.events.find((event) => event.type === 'function_enter' && event.functionId === failId),
		).toBeDefined();
		expectCompleteCallTree(state?.events ?? []);
	});

	test('aggregates successful repeated calls into a source-addressable event', () => {
		const execution = createExecutionRecorder({ enabled: true });
		const transformItem = execution.trace('src/wallets.ts:transformItem@20:10', (id: number) => ({
			id,
			balance: 2,
		}));
		const handle = execution.trace('src/wallets.ts:handle@10:1', () => {
			for (let id = 1; id <= 1_000; id++) transformItem(id);
			throw new Error('response validation failed');
		});
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'http' }, handle);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const transformItemId = functionId(state, 'transformItem');
		const capturedCalls = state?.events.filter(
			(event) => event.type === 'function_enter' && event.functionId === transformItemId,
		);
		expect(capturedCalls).toHaveLength(3);
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{
				type: 'function_calls_suppressed',
				functionId: transformItemId,
				parentCallId: 1,
				suppressedCallCount: 997,
				lastTimestampMs: expect.any(Number),
				totalDurationMs: expect.any(Number),
			},
		);
		expect(execution.getStats().repeatedCallsSuppressed).toBe(997);
		expect(state?.events).toHaveLength(9);
	});

	test('counts a traced async throw after suppression as another successful Promise return', async () => {
		const execution = createExecutionRecorder({ enabled: true });
		const processItem = execution.trace('src/jobs.ts:processItem@8:1', async (id: number) => {
			await Promise.resolve();
			if (id === 5) throw new Error(`failed-${id}`);
			return id;
		});
		const processAll = execution.trace('src/jobs.ts:processAll@1:1', async () => {
			for (let id = 1; id <= 5; id++) await processItem(id);
		});
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'job' }, processAll);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const processItemId = functionId(state, 'processItem');
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{ suppressedCallCount: 2 },
		);
		expect(
			state?.events.some(
				(event) =>
					event.type === 'function_enter' &&
					event.functionId === processItemId &&
					event.args?.[0] === 5,
			),
		).toBe(false);
	});

	test('excludes configured sources and their nested call subtree without hiding later calls', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			excludeSources: ['packages/shared-logger/**'],
		});
		const stringify = execution.trace(
			'packages/shared-utils/json.ts:stringify@3:1',
			(value: unknown) => JSON.stringify(value),
		);
		const info = execution.trace('packages/shared-logger/src/logger.ts:info@20:2', () =>
			stringify({ duplicated: 'log context' }),
		);
		const handler = execution.trace('apps/api/src/handler.ts:handler@5:1', () => {
			info();
			stringify({ useful: 'application state' });
			throw new Error('failed after logging');
		});
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'http' }, handler);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const enters = state?.events.filter((event) => event.type === 'function_enter');
		expect(enters?.map((event) => event.functionId)).toEqual([
			functionId(state, 'handler'),
			functionId(state, 'stringify'),
		]);
		expect(enters?.[1]).toMatchObject({ args: [{ useful: 'application state' }], parentCallId: 1 });
	});

	test('runFunction preserves the callback result when no execution is active', () => {
		const execution = createExecutionRecorder({ enabled: true });
		expect(execution.runFunction('src/math.ts:add', [1, 2], () => 3)).toBe(3);
		expect(execution.getStats()).toMatchObject({
			errorSnapshots: 0,
			successfulExecutionsDiscarded: 0,
			truncatedEvents: 0,
			repeatedCallsSuppressed: 0,
		});
	});

	test('counts only successful executions as discarded', () => {
		const execution = createExecutionRecorder({ enabled: true });

		runScoped(execution, { kind: 'job', name: 'success' }, () => 'done');
		try {
			runScoped(execution, { kind: 'job', name: 'failure' }, () => {
				throw new Error('failed');
			});
		} catch {
			// The escaped application error is expected.
		}

		expect(execution.getStats()).toMatchObject({
			errorSnapshots: 1,
			successfulExecutionsDiscarded: 1,
		});
	});

	test('degrades to explicit partial state under the global active-memory budget', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			maxActiveMemoryBytes: 3_000,
		});
		const fail = execution.trace('src/budget.ts:fail@1:1', (payload: string) => {
			throw new Error(`failed-${payload.length}`);
		});
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job', name: 'budgeted' }, () => fail('x'.repeat(1_000)));
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.capture).toMatchObject({
			completeness: 'partial',
			reason: 'process_memory_budget',
			valuesDropped: 1,
		});
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			args: [{ __rasputin_type: 'omitted', __reason: 'process_memory_budget' }],
		});
		expect(execution.getStats()).toMatchObject({
			activeExecutions: 0,
			memoryPressureExecutions: 1,
			valuesDroppedByMemoryBudget: 1,
			partialErrorSnapshots: 1,
		});
		expect(execution.getStats().activeEstimatedBytes).toBe(0);
	});

	test('applies the active-memory budget across overlapping executions', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			maxActiveMemoryBytes: 1_500,
		});
		const first = execution.createScope({ kind: 'job', name: 'first' });
		const second = execution.createScope({ kind: 'job', name: 'second' });
		const fail = execution.trace('src/budget.ts:overlap@1:1', () => {
			throw new Error('overlap failed');
		});
		let thrown: unknown;
		try {
			second.run(fail);
		} catch (error) {
			thrown = error;
		}

		const state = observeState(second, execution, thrown);
		expect(state?.events).toEqual([]);
		expect(state?.capture).toEqual({
			completeness: 'partial',
			reason: 'process_memory_budget',
			valuesDropped: 0,
			eventsDropped: 2,
		});
		expect(execution.getStats()).toMatchObject({
			activeExecutions: 2,
			activeEstimatedBytes: 1_024,
			peakActiveExecutions: 2,
			memoryPressureExecutions: 1,
			eventsDroppedByMemoryBudget: 2,
		});

		second.finish();
		first.finish();
		expect(execution.getStats()).toMatchObject({
			activeExecutions: 0,
			activeEstimatedBytes: 0,
		});
	});

	test('accumulates inline timing stats for successful, thrown, and concurrent executions', async () => {
		process.env.RASPUTIN_RECORDER_PHASE_TIMING = '1';
		const execution = createExecutionRecorder({ enabled: true });
		const traced = execution.trace('src/stats.ts:work', async (delayMs: number) => {
			if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
			if (delayMs < 0) throw new Error('failed');
		});
		const fail = execution.trace('src/stats.ts:fail', () => {
			throw new Error('failed');
		});

		await runScoped(execution, { kind: 'job', name: 'success' }, () => traced(0));
		try {
			runScoped(execution, { kind: 'job', name: 'failure' }, () => fail());
		} catch {
			// The escaped application error is expected.
		}

		const beforeConcurrent = execution.getStats();
		await Promise.all([
			runScoped(execution, { kind: 'job', name: 'concurrent-a' }, () => traced(5)),
			runScoped(execution, { kind: 'job', name: 'concurrent-b' }, () => traced(1)),
		]);
		const afterConcurrent = execution.getStats();

		expect(beforeConcurrent.measuredExecutions).toBe(2);
		expect(beforeConcurrent.totalInlineWallTimeMs).toBeGreaterThan(0);
		expect(beforeConcurrent.maxInlineWallTimeMs).toBeGreaterThan(0);
		expect(beforeConcurrent.maxInlineWallTimeMs).toBeLessThanOrEqual(
			beforeConcurrent.totalInlineWallTimeMs,
		);

		expect(afterConcurrent.measuredExecutions).toBe(4);
		expect(afterConcurrent.totalInlineWallTimeMs).toBeGreaterThan(
			beforeConcurrent.totalInlineWallTimeMs,
		);
		expect(afterConcurrent.maxInlineWallTimeMs).toBeGreaterThanOrEqual(
			beforeConcurrent.maxInlineWallTimeMs,
		);
		delete process.env.RASPUTIN_RECORDER_PHASE_TIMING;
	});

	test('does not count inline timing for runFunction outside an active execution', () => {
		const execution = createExecutionRecorder({ enabled: true });
		execution.runFunction('src/math.ts:add', [1, 2], () => 3);
		expect(execution.getStats()).toMatchObject({
			measuredExecutions: 0,
			totalInlineWallTimeMs: 0,
			maxInlineWallTimeMs: 0,
		});
	});

	test('reports recorder work factors without counting calls outside a scope', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			maxCapturedCallsPerFunction: 1,
		});
		const increment = execution.trace('src/stats.ts:increment', (value: number) => value + 1);

		increment(0);
		runScoped(execution, { kind: 'job', name: 'work-factors' }, () => {
			increment(1);
			increment(2);
		});

		expect(execution.getStats()).toMatchObject({
			functionCallsObserved: 2,
			functionCallsCaptured: 1,
			functionCallsExcluded: 0,
			repeatedCallsSuppressed: 1,
			serializedValues: 2,
			serializedValueNodes: 2,
		});
		expect(execution.getStats().serializedValueBytes).toBeGreaterThan(0);
	});
});
