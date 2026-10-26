import { describe, expect, test } from 'bun:test';
import {
	ExecutionJournal,
	ExecutionJournalPool,
	KIND_EXIT,
	KIND_THROW,
	TIMING_UNAVAILABLE,
} from '../../src/execution-recorder/execution-journal';
import {
	estimatedCallBytesFor,
	type PreparedFunctionPlan,
} from '../../src/execution-recorder/function-plan';

const plan = (runtimePlanId: number, name: string): PreparedFunctionPlan => {
	const functionId = `src/journal.ts:${name}@${runtimePlanId}:1`;
	return {
		runtimePlanId,
		functionId,
		definition: { functionId, name },
		excluded: false,
		estimatedCallBytes: estimatedCallBytesFor(functionId),
		omitCallValues: false,
	};
};

describe('execution journal', () => {
	test('materializes complete call pairs and suppression placeholders in order', () => {
		const journal = new ExecutionJournal(16);
		const outer = plan(1, 'outer');
		const inner = plan(2, 'inner');
		journal.notePlan(1);
		journal.notePlan(2);
		journal.startCall(1, 1, undefined, 1_000_000n, ['a']);
		journal.startCall(2, 2, 1, 2_000_000n, [1]);
		journal.finishCall(KIND_EXIT, 2, 3_000_000n, 1_000_000n, 1);
		const group = {
			count: 4,
			firstTimestampNs: 10n,
			lastTimestampNs: 40n,
			sampledDurationNs: 12n,
			sampledDurationCount: 4,
			firstTimed: true,
			lastTimed: true,
			functionId: inner.functionId,
			runtimePlanId: 2,
			parentCallId: 1,
			storageIndex: -1,
			retainedIndex: -1,
		};
		journal.appendSuppressed(group);
		journal.finishCall(KIND_THROW, 1, 5_000_000n, 4_000_000n, { message: 'failed' });

		const plans = [undefined, outer, inner];
		const { events, functions } = journal.materialize(plans, 0n);
		expect(functions.map((definition) => definition.name)).toEqual(['outer', 'inner']);
		expect(events.map((event) => event.type)).toEqual([
			'function_enter',
			'function_enter',
			'function_exit',
			'function_calls_suppressed',
			'function_throw',
		]);
		expect(events[3]).toMatchObject({
			type: 'function_calls_suppressed',
			suppressedCallCount: 4,
			parentCallId: 1,
		});
	});

	test('evicts suppression placeholders before completed leaves and preserves pairs', () => {
		const journal = new ExecutionJournal(6);
		journal.notePlan(1);
		journal.startCall(1, 1, undefined, 1n, []);
		journal.finishCall(KIND_EXIT, 1, 2n, 1n, 'a');
		journal.startCall(1, 2, undefined, 3n, []);
		journal.finishCall(KIND_EXIT, 2, 4n, 1n, 'b');
		const group = {
			count: 2,
			firstTimestampNs: 5n,
			lastTimestampNs: 6n,
			sampledDurationNs: 2n,
			sampledDurationCount: 2,
			firstTimed: true,
			lastTimed: true,
			functionId: 'child',
			runtimePlanId: 1,
			storageIndex: -1,
			retainedIndex: -1,
		};
		expect(journal.appendSuppressed(group)).toBeTrue();
		expect(
			journal.forceCompletedCall(1, 3, undefined, 7n, ['late'], KIND_THROW, 8n, 1n, 'err'),
		).toBeTrue();
		expect(journal.dropped).toBeGreaterThan(0);

		const { events } = journal.materialize([undefined, plan(1, 'child')], 0n);
		expect(events.length).toBeLessThanOrEqual(6);
		expect(
			events.some((event) => event.type === 'function_throw' && event.callId === 3),
		).toBeTrue();
		const enters = new Set(
			events.filter((event) => event.type === 'function_enter').map((event) => event.callId),
		);
		for (const event of events) {
			if (event.type === 'function_exit' || event.type === 'function_throw') {
				expect(enters.has(event.callId)).toBeTrue();
			}
		}
	});

	test('pool reuses journals after clearing application references', () => {
		const pool = new ExecutionJournalPool(8, 2);
		const first = pool.acquire();
		first.startCall(1, 1, undefined, 1n, [{ secret: 'do-not-retain' }]);
		first.finishCall(KIND_EXIT, 1, 2n, 1n, { secret: 'do-not-retain' });
		pool.release(first);
		expect(pool.hits).toBe(0);
		expect(pool.misses).toBe(1);

		const second = pool.acquire();
		expect(second).toBe(first);
		expect(pool.hits).toBe(1);
		const { events } = second.materialize([undefined, plan(1, 'work')], 0n);
		expect(events).toEqual([]);

		pool.release(second);
		pool.release(pool.acquire());
		const extra = pool.acquire();
		pool.release(extra);
		pool.release(pool.acquire());
		expect(pool.stats().journalPoolSize).toBeLessThanOrEqual(2);
	});

	test('payload storage stays within event capacity under heavy eviction', () => {
		const journal = new ExecutionJournal(2);
		journal.notePlan(1);
		for (let callId = 1; callId <= 100_000; callId++) {
			expect(
				journal.forceCompletedCall(
					1,
					callId,
					undefined,
					1n,
					[callId],
					KIND_THROW,
					2n,
					1n,
					`err-${callId}`,
				),
			).toBeTrue();
		}
		expect(journal.eventCount).toBeLessThanOrEqual(2);
		expect(journal.payloadSlotCount).toBeLessThanOrEqual(2);
		expect(journal.payloadSlotCount).toBe(journal.eventCount);
	});

	test('sanitizes non-finite capacity instead of throwing', () => {
		const journal = new ExecutionJournal(Number.POSITIVE_INFINITY);
		expect(journal.capacity).toBe(1500);
		journal.notePlan(1);
		journal.startCall(1, 1, undefined, 1n, ['ok']);
		expect(journal.hasOpenCalls).toBeTrue();
		journal.finishCall(KIND_THROW, 1, 2n, 1n, 'err');
		expect(journal.hasOpenCalls).toBeFalse();
		expect(journal.eventCount).toBe(2);
	});

	test('omits unmeasured timestamps instead of writing zero', () => {
		const journal = new ExecutionJournal(16);
		journal.notePlan(1);
		journal.startCall(1, 1, undefined, TIMING_UNAVAILABLE, []);
		journal.finishCall(KIND_EXIT, 1, TIMING_UNAVAILABLE, TIMING_UNAVAILABLE, 'ok');
		journal.startCall(1, 2, undefined, TIMING_UNAVAILABLE, ['late']);
		journal.finishCall(KIND_THROW, 2, 5_000_000n, TIMING_UNAVAILABLE, 'err');
		const group = {
			count: 3,
			firstTimestampNs: 0n,
			lastTimestampNs: 0n,
			sampledDurationNs: 0n,
			sampledDurationCount: 0,
			firstTimed: false,
			lastTimed: false,
			functionId: plan(1, 'child').functionId,
			runtimePlanId: 1,
			storageIndex: -1,
			retainedIndex: -1,
		};
		expect(journal.appendSuppressed(group)).toBeTrue();

		const { events } = journal.materialize([undefined, plan(1, 'child')], 0n);
		expect(events[0]).toEqual({
			type: 'function_enter',
			callId: 1,
			functionId: plan(1, 'child').functionId,
			args: [],
		});
		expect(events[1]).toEqual({
			type: 'function_exit',
			callId: 1,
			returnValue: 'ok',
		});
		expect(events[2]).toEqual({
			type: 'function_enter',
			callId: 2,
			functionId: plan(1, 'child').functionId,
			args: ['late'],
		});
		expect(events[3]).toEqual({
			type: 'function_throw',
			callId: 2,
			error: 'err',
			timestampMs: 5,
		});
		expect(events[4]).toEqual({
			type: 'function_calls_suppressed',
			functionId: plan(1, 'child').functionId,
			suppressedCallCount: 3,
			sampledDurationCount: 0,
		});
	});
});
