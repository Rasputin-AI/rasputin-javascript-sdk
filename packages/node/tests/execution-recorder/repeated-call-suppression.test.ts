import { describe, expect, test } from 'bun:test';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

type CapturedState = NonNullable<
	ReturnType<ReturnType<typeof createExecutionRecorder>['getErrorState']>
>;

const functionId = (state: CapturedState | undefined, name: string): string => {
	const id = state?.functions.find((definition) => definition.name === name)?.functionId;
	if (!id) throw new Error(`missing function definition for ${name}`);
	return id;
};

const expectCompleteCallTree = (events: CapturedState['events']) => {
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

describe('repeated-call suppression', () => {
	test('records exact suppressed counts, timestamps, duration, and event order', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const child = execution.trace('src/items.ts:child@2:1', (id: number) => id);
		const handle = execution.trace('src/items.ts:handle@1:1', () => {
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
		const childId = functionId(state, 'child');
		const captured = state?.events.filter(
			(event) => event.type === 'function_enter' && event.functionId === childId,
		);
		const summary = state?.events.find((event) => event.type === 'function_calls_suppressed');
		const lastCaptured = captured?.at(-1);
		const lastCapturedCallId =
			lastCaptured?.type === 'function_enter' ? lastCaptured.callId : undefined;
		const lastCapturedExit = state?.events.find(
			(event) => event.type === 'function_exit' && event.callId === lastCapturedCallId,
		);
		expect(captured).toHaveLength(1);
		expect(summary).toMatchObject({
			type: 'function_calls_suppressed',
			functionId: childId,
			parentCallId: 1,
			suppressedCallCount: 7,
		});
		expect(summary?.type === 'function_calls_suppressed' ? summary.suppressedCallCount : 0).toBe(7);
		expect(execution.getStats().repeatedCallsSuppressed).toBe(7);
		expect(state?.events.map((event) => event.type)).toEqual([
			'function_enter',
			'function_enter',
			'function_exit',
			'function_calls_suppressed',
			'function_throw',
		]);
		if (summary?.type === 'function_calls_suppressed') {
			if (
				summary.timestampMs === undefined ||
				summary.lastTimestampMs === undefined ||
				summary.totalDurationMs === undefined
			) {
				throw new Error('expected measured suppression timings');
			}
			if (lastCapturedExit?.type === 'function_exit') {
				const exitAt = lastCapturedExit.timestampMs;
				if (exitAt === undefined) throw new Error('expected measured suppression timings');
				expect(summary.timestampMs).toBeGreaterThanOrEqual(exitAt);
				expect(summary.lastTimestampMs).toBeGreaterThanOrEqual(summary.timestampMs);
				expect(summary.totalDurationMs).toBeGreaterThanOrEqual(0);
				expect(summary.totalDurationMs).toBe(Number(summary.totalDurationMs.toFixed(4)));
				expect(summary.lastTimestampMs - summary.timestampMs).toBeGreaterThanOrEqual(
					summary.totalDurationMs - 0.0001,
				);
			}
		}
		const firstSnapshot = errorState(execution, thrown);
		const secondSnapshot = errorState(execution, thrown);
		expect(
			firstSnapshot?.events.find((event) => event.type === 'function_calls_suppressed'),
		).toEqual(secondSnapshot?.events.find((event) => event.type === 'function_calls_suppressed'));
		expectCompleteCallTree(state?.events ?? []);
	});

	test('keeps separate aggregates for the same function under different parents', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const child = execution.trace('src/tree.ts:child@3:1', (id: number) => id);
		const parentA = execution.trace('src/tree.ts:parentA@1:1', () => {
			for (let id = 1; id <= 5; id++) child(id);
		});
		const parentB = execution.trace('src/tree.ts:parentB@2:1', () => {
			for (let id = 1; id <= 5; id++) child(id);
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				parentA();
				parentB();
				throw new Error('failed');
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const parentACallId = state?.events.find(
			(event) =>
				event.type === 'function_enter' && event.functionId === functionId(state, 'parentA'),
		);
		const parentBCallId = state?.events.find(
			(event) =>
				event.type === 'function_enter' && event.functionId === functionId(state, 'parentB'),
		);
		const summaries = state?.events.filter((event) => event.type === 'function_calls_suppressed');
		expect(summaries).toHaveLength(2);
		expect(
			summaries
				?.map((event) => event.parentCallId)
				.sort((left, right) => (left ?? 0) - (right ?? 0)),
		).toEqual(
			[
				parentACallId?.type === 'function_enter' ? parentACallId.callId : undefined,
				parentBCallId?.type === 'function_enter' ? parentBCallId.callId : undefined,
			].sort((left, right) => (left ?? 0) - (right ?? 0)),
		);
		expect(summaries?.every((event) => event.suppressedCallCount === 4)).toBeTrue();
		expect(execution.getStats().repeatedCallsSuppressed).toBe(8);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('aggregates async repeated calls without observing later Promise settlement', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const child = execution.trace('src/async.ts:child@2:1', async (id: number) => {
			await Promise.resolve();
			if (id === 6) throw new Error(`failed-${id}`);
			return id;
		});
		const handle = execution.trace('src/async.ts:handle@1:1', async () => {
			for (let id = 1; id <= 6; id++) await child(id);
		});

		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'job' }, handle);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const childId = functionId(state, 'child');
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{
				suppressedCallCount: 5,
				parentCallId: 1,
			},
		);
		expect(
			state?.events.some(
				(event) =>
					event.type === 'function_enter' && event.functionId === childId && event.args?.[0] === 6,
			),
		).toBe(false);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('reinserts a suppression summary after its placeholder is evicted', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxEventsPerExecution: 9,
			maxCapturedCallsPerFunction: 3,
		});
		const child = execution.trace('src/evict.ts:child@2:1', (id: number) => id);
		const fail = execution.trace('src/evict.ts:fail@3:1', () => {
			throw new Error('inner');
		});
		const handle = execution.trace('src/evict.ts:handle@1:1', () => {
			for (let id = 1; id <= 10; id++) child(id);
			try {
				fail();
			} catch {
				// Evict older recorder events, then keep running.
			}
			for (let id = 11; id <= 15; id++) child(id);
			throw new Error('outer');
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, handle);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const summary = state?.events.find((event) => event.type === 'function_calls_suppressed');
		expect(summary).toMatchObject({
			type: 'function_calls_suppressed',
			suppressedCallCount: 12,
			parentCallId: 1,
		});
		expect(execution.getStats().repeatedCallsSuppressed).toBe(12);
		expect(state?.truncated?.eventsDropped).toBeGreaterThan(0);
		expect(
			state?.events.some((event) => event.type === 'function_throw' && event.callId === 1),
		).toBeTrue();
		expectCompleteCallTree(state?.events ?? []);
	});

	test('drops additional summaries once the bounded event buffer is full', () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxEventsPerExecution: 8,
			maxCapturedCallsPerFunction: 3,
		});
		const child = execution.trace('src/full.ts:child@2:1', (id: number) => id);
		const handle = execution.trace('src/full.ts:handle@1:1', () => {
			for (let id = 1; id <= 20; id++) child(id);
			throw new Error('failed');
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, handle);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		expect(state?.events.length).toBeLessThanOrEqual(8);
		const dropped = state?.truncated?.eventsDropped ?? 0;
		expect(dropped).toBeGreaterThan(0);
		expect(execution.getStats().truncatedEvents).toBe(dropped);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('captures a suppressed invocation that later throws with arguments and parent', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const child = execution.trace('src/throw.ts:child@2:1', (id: number) => {
			if (id === 5) throw new Error(`failed-${id}`);
			return id;
		});
		const handle = execution.trace('src/throw.ts:handle@1:1', () => {
			for (let id = 1; id <= 5; id++) child(id);
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, handle);
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const childId = functionId(state, 'child');
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{
				suppressedCallCount: 3,
			},
		);
		const failingEnter = state?.events.find(
			(event) =>
				event.type === 'function_enter' && event.functionId === childId && event.args?.[0] === 5,
		);
		expect(failingEnter).toMatchObject({ parentCallId: 1, args: [5] });
		const failingCallId = failingEnter?.type === 'function_enter' ? failingEnter.callId : undefined;
		expect(
			state?.events.find(
				(event) => event.type === 'function_throw' && event.callId === failingCallId,
			),
		).toMatchObject({
			type: 'function_throw',
			error: expect.objectContaining({
				__rasputin_type: 'Error',
				message: 'failed-5',
			}),
		});
		expectCompleteCallTree(state?.events ?? []);
	});

	test('alternating parent IDs and nested parents remain separate suppression groups', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const child = execution.trace('src/parents.ts:child@4:1', (id: number) => id);
		const nested = execution.trace('src/parents.ts:nested@3:1', () => {
			for (let id = 1; id <= 5; id++) child(id);
		});
		const parentA = execution.trace('src/parents.ts:parentA@1:1', () => {
			for (let id = 1; id <= 4; id++) child(id);
			nested();
		});
		const parentB = execution.trace('src/parents.ts:parentB@2:1', () => {
			for (let id = 1; id <= 4; id++) child(id);
		});

		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				parentA();
				parentB();
				parentA();
				parentB();
				throw new Error('failed');
			});
		} catch (error) {
			thrown = error;
		}

		const state = errorState(execution, thrown);
		const childId = functionId(state, 'child');
		const summaries = state?.events.filter((event) => event.type === 'function_calls_suppressed');
		const childSummaries = summaries?.filter((event) => event.functionId === childId);
		const parentIds = new Set(childSummaries?.map((event) => event.parentCallId));
		expect(parentIds.size).toBeGreaterThanOrEqual(3);
		expect(childSummaries?.every((event) => event.functionId === childId)).toBeTrue();
		expectCompleteCallTree(state?.events ?? []);
	});
});
