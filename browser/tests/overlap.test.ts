import { describe, expect, test } from 'bun:test';
import { getBrowserRuntimeState } from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadInstrumented,
	startRuntime,
	waitForSettling,
	withClick,
} from './helpers.ts';

describe('browser overlapping executions', () => {
	test('a second click while the first await is pending stays isolated', async () => {
		startRuntime({ settlingMs: 20 });
		let releaseFirst: ((value: string) => void) | undefined;
		let releaseSecond: ((value: string) => void) | undefined;
		const firstGate = new Promise<string>((resolve) => {
			releaseFirst = resolve;
		});
		const secondGate = new Promise<string>((resolve) => {
			releaseSecond = resolve;
		});
		const source = `
async function checkout(gate, id) {
  const token = await gate;
  return id + ':' + token;
}
`;
		const checkout = expectFunction(loadInstrumented(source, 'overlap-click.js', 'checkout'));
		const first = withClick(() => checkout(firstGate, 'A'));
		const second = withClick(() => checkout(secondGate, 'B'));
		expect(getBrowserRuntimeState().open).toHaveLength(2);
		releaseSecond?.('two');
		expect(await second).toBe('B:two');
		releaseFirst?.('one');
		expect(await first).toBe('A:one');
		await waitForSettling(40);
		const state = getBrowserRuntimeState();
		expect(state.open).toHaveLength(0);
		expect(state.stats.successfulExecutionsDiscarded).toBeGreaterThanOrEqual(2);
	});

	test('Promise.race overlap does not mix parentage across clicks', async () => {
		startRuntime({ settlingMs: 20 });
		let releaseA: ((value: string) => void) | undefined;
		let releaseB: ((value: string) => void) | undefined;
		const gateA = new Promise<string>((resolve) => {
			releaseA = resolve;
		});
		const gateB = new Promise<string>((resolve) => {
			releaseB = resolve;
		});
		const source = `
async function raced(gate) {
  return await Promise.race([gate, new Promise(() => {})]);
}
`;
		const raced = expectFunction(loadInstrumented(source, 'overlap-race.js', 'raced'));
		const a = withClick(() => raced(gateA));
		const b = withClick(() => raced(gateB));
		expect(getBrowserRuntimeState().open).toHaveLength(2);
		releaseA?.('A-win');
		releaseB?.('B-win');
		expect(await a).toBe('A-win');
		expect(await b).toBe('B-win');
	});
});
