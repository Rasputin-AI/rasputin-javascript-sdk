import { evaluateFixture, lastState, plainOrigin, waitForRuntime } from './helpers.ts';
import { expect, test } from './test.ts';

test.skip(({ browserName }) => browserName !== 'chromium', 'overhead is Chromium-only');

test.beforeEach(async ({ page }) => {
	await page.goto('/');
	await waitForRuntime(page);
});

test('call-heavy and 60fps workloads produce comparable measurements', async ({
	page,
	browser,
}) => {
	const instrumentedHeavy = await evaluateFixture<{
		elapsedMs: number;
		iterations: number;
		total: number;
	}>(page, 'runCallHeavy', 8_000);
	const instrumentedFps = await evaluateFixture<{
		frames: number;
		elapsedMs: number;
		longGaps: number;
	}>(page, 'runAnimation', 2_000);

	const plainPage = await browser.newPage();
	await plainPage.goto(`${plainOrigin}/`);
	await plainPage.waitForFunction(() => !!Reflect.get(window, '__rasputinFixture'));
	const plainHeavy = await evaluateFixture<{ elapsedMs: number }>(plainPage, 'runCallHeavy', 8_000);
	const plainFps = await evaluateFixture<{ frames: number; longGaps: number; elapsedMs: number }>(
		plainPage,
		'runAnimation',
		2_000,
	);
	await plainPage.close();

	const heap = await page.evaluate(() => {
		const memory = (
			performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }
		).memory;
		return memory
			? { used: memory.usedJSHeapSize, total: memory.totalJSHeapSize }
			: { used: 0, total: 0 };
	});

	const summary = {
		instrumentedHeavy,
		plainHeavy,
		instrumentedFps,
		plainFps,
		heap,
		perCallNsInstrumented: (instrumentedHeavy.elapsedMs * 1_000_000) / instrumentedHeavy.iterations,
		perCallNsPlain: (plainHeavy.elapsedMs * 1_000_000) / 8_000,
	};
	console.log(`OVERHEAD ${JSON.stringify(summary)}`);
	test.info().annotations.push({
		type: 'overhead',
		description: JSON.stringify(summary),
	});
	expect(instrumentedHeavy.iterations).toBe(8_000);
	expect(instrumentedFps.frames).toBeGreaterThan(60);
	expect(plainFps.frames).toBeGreaterThan(60);
});

test('successful clicks discard and memory stays bounded', async ({ page }) => {
	for (let index = 0; index < 20; index += 1) {
		await page.click('#prime');
		await page.waitForTimeout(30);
	}
	await page.waitForTimeout(250);
	const state = await lastState<{
		open: unknown[];
		history: unknown[];
		stats: {
			successfulExecutionsDiscarded: number;
			activeEstimatedBytes: number;
			peakActiveEstimatedBytes: number;
		};
	}>(page);
	expect(state.stats.successfulExecutionsDiscarded).toBeGreaterThanOrEqual(20);
	expect(
		state.open.every((entry) => {
			if (!entry || typeof entry !== 'object' || !('functionNames' in entry)) return false;
			const names = Reflect.get(entry, 'functionNames');
			return Array.isArray(names) && names.includes('lastState');
		}),
	).toBe(true);
	expect(state.history.length).toBeLessThanOrEqual(16);
});

test('eight overlapping checkouts stay isolated', async ({ page }) => {
	await page.evaluate(() => {
		const api = Reflect.get(window, '__rasputinFixture') as { setFailMode: (mode: string) => void };
		api.setFailMode('none');
		const button = document.getElementById('checkout');
		if (!button) throw new Error('missing checkout');
		for (let index = 0; index < 8; index += 1) button.click();
	});
	await page.waitForTimeout(500);
	const state = await lastState<{
		open: Array<{ executionId: string }>;
		recent: Array<{ executionId: string }>;
		stats: { peakActiveExecutions: number };
	}>(page);
	const ids = new Set([...state.open, ...state.recent].map((entry) => entry.executionId));
	expect(ids.size).toBeGreaterThanOrEqual(5);
	expect(state.stats.peakActiveExecutions).toBeGreaterThanOrEqual(5);
});
