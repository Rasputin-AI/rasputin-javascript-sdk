import { lastHistory, lastSnapshot, lastState, waitForRuntime } from './helpers.ts';
import { expect, test } from './test.ts';

type Snapshot = {
	historyLinks: Array<{ executionId: string; relationship: string; key?: string }>;
};

type History = Array<{
	executionId: string;
	functionNames: string[];
	writes: Array<{ key: string; value: unknown }>;
}>;

type State = {
	stats: { successfulExecutionsDiscarded: number };
};

test.beforeEach(async ({ page }) => {
	await page.goto('/');
	await waitForRuntime(page);
});

test('prime success is discarded but remains a last-observed-write for checkout', async ({
	page,
}) => {
	await page.click('#prime');
	await page.waitForTimeout(150);
	const history = await lastHistory<History>(page);
	expect(history.some((entry) => entry.functionNames.includes('prime'))).toBe(true);
	expect(
		history.some((entry) => entry.writes.some((write) => write.key === 'state.discount')),
	).toBe(true);
	const state = await lastState<State>(page);
	expect(state.stats.successfulExecutionsDiscarded).toBeGreaterThanOrEqual(1);

	await page.evaluate(() => {
		const api = Reflect.get(window, '__rasputinFixture') as { setFailMode: (mode: string) => void };
		api.setFailMode('awaited');
	});
	await page.click('#checkout');
	await page.waitForFunction(() => !!Reflect.get(window, '__rasputinLastError'));
	const snapshot = await lastSnapshot<Snapshot | undefined>(page);
	expect(snapshot?.historyLinks[0]?.relationship).toBe('last-observed-write');
	expect(snapshot?.historyLinks[0]?.key).toBe('state.discount');
	expect(history.map((entry) => entry.executionId)).toContain(
		snapshot?.historyLinks[0]?.executionId,
	);
});
