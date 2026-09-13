import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState, getBrowserRuntimeState } from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadInstrumented,
	startRuntime,
	waitForSettling,
	withClick,
} from './helpers.ts';

describe('closed executions stay closed', () => {
	test('late resume after hold close does not reopen the recording', async () => {
		startRuntime({ settlingMs: 5, holdMs: 25 });
		let release: ((value: string) => void) | undefined;
		const gate = new Promise<string>((resolve) => {
			release = resolve;
		});
		const source = `
async function work(gate) {
  await gate;
  return later();
}
function later() { throw new Error('late-resume') }
`;
		const work = expectFunction(loadInstrumented(source, 'closed-resume.js', 'work'));
		const pending = Promise.resolve(withClick(() => work(gate)));
		await waitForSettling(60);
		expect(getBrowserRuntimeState().open).toHaveLength(0);
		const discarded = getBrowserRuntimeState().stats.successfulExecutionsDiscarded;
		release?.('go');
		let thrown: unknown;
		try {
			await pending;
		} catch (error) {
			thrown = error;
		}
		expect(thrown instanceof Error ? thrown.message : undefined).toBe('late-resume');
		expect(await pending.catch((error: unknown) => error)).toBe(thrown);
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.kind).toBe('detached');
		expect(
			snapshot?.events[0] &&
				snapshot.events[0].type === 'function_enter' &&
				snapshot.events[0].provenance,
		).not.toBe('observed');
		expect(snapshot?.functions.some((fn) => fn.name === 'later')).toBe(true);
		expect(getBrowserRuntimeState().stats.successfulExecutionsDiscarded).toBe(discarded);
	});

	test('a throw inside the same function after late resume does not mutate the closed execution', async () => {
		startRuntime({ settlingMs: 5, holdMs: 25 });
		let release: ((value: string) => void) | undefined;
		const gate = new Promise<string>((resolve) => {
			release = resolve;
		});
		const source = `
async function work(gate) {
  await gate;
  throw new Error('same-fn');
}
`;
		const work = expectFunction(loadInstrumented(source, 'closed-same.js', 'work'));
		const pending = withClick(() => work(gate));
		await waitForSettling(60);
		const snapshotsBefore = getBrowserRuntimeState().snapshots.length;
		release?.('go');
		await expect(pending).rejects.toThrow('same-fn');
		expect(getBrowserRuntimeState().snapshots.length).toBe(snapshotsBefore);
		expect(getBrowserRuntimeState().open).toHaveLength(0);
	});
});
