import { describe, expect, test } from 'bun:test';
import {
	getBrowserErrorState,
	getBrowserHistory,
	getBrowserRuntimeState,
} from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadInstrumented,
	startRuntime,
	waitForSettling,
	withClick,
} from './helpers.ts';

describe('browser successful-history ring', () => {
	test('a later error links the last observed write from a discarded success', async () => {
		startRuntime({ settlingMs: 15, maxHistory: 8 });
		const source = `
function prime() {
  globalThis.__rasputinRuntime.noteStateWrite('state.discount', null)
  globalThis.__rasputinRuntime.noteStateWrite('state.note', 'primed-null-discount')
  return 'primed-null-discount'
}
function checkout() {
  explode()
}
function explode() {
  globalThis.__rasputinRuntime.noteStateRead('state.discount', null)
  throw new TypeError('cannot read code')
}
`;
		const prime = expectFunction(loadInstrumented(source, 'history-prime.js', 'prime'));
		const checkout = expectFunction(loadInstrumented(source, 'history-prime.js', 'checkout'));
		withClick(() => prime());
		await waitForSettling(30);
		expect(getBrowserHistory()).toHaveLength(1);
		expect(getBrowserRuntimeState().stats.successfulExecutionsDiscarded).toBe(1);
		expect(getBrowserHistory()[0]?.writes.map((write) => write.key)).toEqual([
			'state.discount',
			'state.note',
		]);

		let thrown: unknown;
		try {
			withClick(() => checkout());
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.historyLinks[0]?.relationship).toBe('last-observed-write');
		expect(snapshot?.historyLinks[0]?.key).toBe('state.discount');
		expect(snapshot?.historyLinks[0]?.executionId).toBe(getBrowserHistory()[0]?.executionId);
	});

	test('without a matching key the prior success is only inferred', async () => {
		startRuntime({ settlingMs: 15 });
		const source = `
function earlier() { return 1 }
function later() { throw new Error('boom') }
`;
		const earlier = expectFunction(loadInstrumented(source, 'history-infer.js', 'earlier'));
		const later = expectFunction(loadInstrumented(source, 'history-infer.js', 'later'));
		withClick(() => earlier());
		await waitForSettling(30);
		let thrown: unknown;
		try {
			withClick(() => later());
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		const priorId = getBrowserHistory()[0]?.executionId;
		if (!priorId) throw new Error('expected prior successful execution');
		expect(snapshot?.historyLinks).toEqual([{ executionId: priorId, relationship: 'inferred' }]);
	});
});
