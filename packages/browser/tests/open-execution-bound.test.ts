import { describe, expect, test } from 'bun:test';
import {
	getBrowserErrorState,
	getBrowserRuntimeState,
	resetBrowserRuntime,
} from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadInstrumented,
	startRuntime,
	waitForSettling,
	withClick,
	withWindowEvent,
} from './helpers.ts';

describe('open execution bound', () => {
	test('a click storm cannot grow open executions or timers unboundedly', async () => {
		startRuntime({ maxOpenExecutions: 32, settlingMs: 80, holdMs: 2_000 });
		const tick = expectFunction(
			loadInstrumented(`function tick(n){ return n }`, 'open-storm.js', 'tick'),
		);
		expect(() => {
			for (let index = 0; index < 2_000; index += 1) {
				withWindowEvent({ type: 'click', isTrusted: true, id: index }, () => tick(index));
			}
		}).not.toThrow();
		const mid = getBrowserRuntimeState();
		expect(mid.open.length).toBeLessThanOrEqual(32);
		expect(mid.stats.peakActiveExecutions).toBeLessThanOrEqual(32);
		expect(mid.stats.executionsDroppedUnderPressure).toBeGreaterThan(1_000);
		await waitForSettling(120);
		const settled = getBrowserRuntimeState();
		expect(settled.open).toHaveLength(0);
		expect(settled.stats.activeEstimatedBytes).toBe(0);
	});

	test('overlapping async interactions stay isolated under the cap', async () => {
		startRuntime({ maxOpenExecutions: 32, settlingMs: 20, holdMs: 2_000 });
		const gates: Array<(value: string) => void> = [];
		const source = `
async function work(gate, label) {
  const token = await gate;
  throw new Error(label + ':' + token);
}
`;
		const work = expectFunction(loadInstrumented(source, 'open-overlap.js', 'work'));
		const pending = Array.from({ length: 8 }, (_, index) => {
			const gate = new Promise<string>((resolve) => {
				gates[index] = resolve;
			});
			return withClick(() => work(gate, `A${index}`));
		});
		expect(getBrowserRuntimeState().open.length).toBe(8);
		for (const [index, release] of gates.entries()) release?.(`t${index}`);
		const thrown: unknown[] = [];
		for (const job of pending) {
			try {
				await job;
			} catch (error) {
				thrown.push(error);
			}
		}
		expect(thrown).toHaveLength(8);
		const messages = thrown.map((error) => (error instanceof Error ? error.message : ''));
		expect(new Set(messages).size).toBe(8);
		expect(messages.every((message) => message.startsWith('A'))).toBe(true);
		for (const error of thrown) {
			const snapshot = getBrowserErrorState(error);
			expect(snapshot?.events.some((event) => event.type === 'function_throw')).toBe(true);
		}
	});

	test('late resume after pressure close does not reopen the old execution', async () => {
		startRuntime({ maxOpenExecutions: 2, settlingMs: 5, holdMs: 2_000 });
		let releaseA: ((value: string) => void) | undefined;
		let releaseB: ((value: string) => void) | undefined;
		const gateA = new Promise<string>((resolve) => {
			releaseA = resolve;
		});
		const gateB = new Promise<string>((resolve) => {
			releaseB = resolve;
		});
		const source = `
async function work(gate) {
  await gate;
  return later();
}
function later() { throw new Error('late-pressure') }
function other() { return 'ok' }
`;
		const work = expectFunction(loadInstrumented(source, 'open-forced-resume.js', 'work'));
		const other = expectFunction(loadInstrumented(source, 'open-forced-resume.js', 'other'));
		const pendingA = Promise.resolve(withClick(() => work(gateA)));
		const pendingB = Promise.resolve(withClick(() => work(gateB)));
		expect(() => withClick(() => other())).not.toThrow();
		expect(getBrowserRuntimeState().stats.executionsDroppedUnderPressure).toBeGreaterThan(0);
		await waitForSettling(20);
		const discarded = getBrowserRuntimeState().stats.successfulExecutionsDiscarded;
		releaseA?.('go');
		let thrown: unknown;
		try {
			await pendingA;
		} catch (error) {
			thrown = error;
		}
		expect(thrown instanceof Error ? thrown.message : undefined).toBe('late-pressure');
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.kind).toBe('detached');
		expect(
			snapshot?.events[0] &&
				snapshot.events[0].type === 'function_enter' &&
				snapshot.events[0].provenance,
		).not.toBe('observed');
		expect(getBrowserRuntimeState().stats.successfulExecutionsDiscarded).toBeGreaterThanOrEqual(
			discarded,
		);
		releaseB?.('go');
		await pendingB.catch(() => undefined);
	});

	test('a later error after pressure close does not mutate the closed execution', async () => {
		startRuntime({ maxOpenExecutions: 2, settlingMs: 5, holdMs: 2_000 });
		let release: ((value: string) => void) | undefined;
		const gate = new Promise<string>((resolve) => {
			release = resolve;
		});
		const source = `
async function work(gate) {
  await gate;
  throw new Error('same-fn-pressure');
}
function other() { return 1 }
`;
		const work = expectFunction(loadInstrumented(source, 'open-forced-same.js', 'work'));
		const other = expectFunction(loadInstrumented(source, 'open-forced-same.js', 'other'));
		const pending = withClick(() => work(gate));
		withClick(() => other());
		withClick(() => other());
		const snapshotsBefore = getBrowserRuntimeState().snapshots.length;
		release?.('go');
		await expect(pending).rejects.toThrow('same-fn-pressure');
		expect(getBrowserRuntimeState().snapshots.length).toBe(snapshotsBefore);
	});

	test('reset after pressure closes leftover timers', async () => {
		startRuntime({ maxOpenExecutions: 4, settlingMs: 80, holdMs: 2_000 });
		const tick = expectFunction(
			loadInstrumented(`function tick(){ return 1 }`, 'open-reset.js', 'tick'),
		);
		for (let index = 0; index < 20; index += 1) {
			withWindowEvent({ type: 'click', isTrusted: true, id: index }, () => tick());
		}
		expect(getBrowserRuntimeState().open.length).toBeGreaterThan(0);
		resetBrowserRuntime();
		expect(getBrowserRuntimeState().open).toHaveLength(0);
		expect(getBrowserRuntimeState().stats.activeEstimatedBytes).toBe(0);
		expect(getBrowserRuntimeState().stats.executionsDroppedUnderPressure).toBe(0);
	});
});
