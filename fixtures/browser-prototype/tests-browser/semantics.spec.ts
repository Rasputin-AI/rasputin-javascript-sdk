import { evaluateFixture, instrumentedOrigin, plainOrigin, waitForRuntime } from './helpers.ts';
import { expect, test } from './test.ts';

type Semantics = {
	thisResult: number;
	syncPromiseSame: boolean;
	asyncWrapped: boolean;
	raceWinner: string;
	rejectedOrder: string[];
	microtaskOrder: string[];
	thrownIsSame: boolean;
};

const readSemantics = async (page: import('@playwright/test').Page, url: string) => {
	await page.goto(url);
	await page.waitForFunction(() => !!Reflect.get(window, '__rasputinFixture'));
	return evaluateFixture<Semantics>(page, 'runSemantics');
};

test('plain and instrumented semantics match', async ({ page, browser }) => {
	const instrumented = await readSemantics(page, `${instrumentedOrigin}/`);
	const plainPage = await browser.newPage();
	const plain = await readSemantics(plainPage, `${plainOrigin}/`);
	await plainPage.close();
	expect(instrumented).toEqual(plain);
	expect(instrumented.thisResult).toBe(10);
	expect(instrumented.syncPromiseSame).toBe(true);
	expect(instrumented.thrownIsSame).toBe(true);
	expect(instrumented.rejectedOrder).toEqual(['catch', 'nope', 'finally']);
	expect(instrumented.microtaskOrder[0]).toBe('sync');
});

test('stopPropagation still fires the handler in both builds', async ({ page, browser }) => {
	await page.goto(`${instrumentedOrigin}/`);
	await waitForRuntime(page);
	await page.evaluate(() => {
		const api = Reflect.get(window, '__rasputinFixture') as { setFailMode: (mode: string) => void };
		api.setFailMode('none');
	});
	await page.click('#stop');
	await page.waitForTimeout(400);
	const instrumentedState = await page.evaluate(() => {
		const api = Reflect.get(window, '__rasputinFixture') as { state: { orderId: string } };
		return api.state.orderId;
	});
	const plainPage = await browser.newPage();
	await plainPage.goto(`${plainOrigin}/`);
	await plainPage.waitForFunction(() => !!Reflect.get(window, '__rasputinFixture'));
	await plainPage.click('#stop');
	await plainPage.waitForTimeout(400);
	const plainState = await plainPage.evaluate(() => {
		const api = Reflect.get(window, '__rasputinFixture') as { state: { orderId: string } };
		return api.state.orderId;
	});
	await plainPage.close();
	expect(instrumentedState).toBe(plainState);
	expect(instrumentedState).toBe('ord_1');
});

test('capture probe introduces no extra traps', async ({ page }) => {
	await page.goto(`${instrumentedOrigin}/`);
	await waitForRuntime(page);
	const result = await evaluateFixture<{
		before: {
			proxy: { get: number; thenReads: number; ownKeys: number };
			getter: number;
			thenable: number;
			coercible: { valueOf: number; toString: number };
		};
		after: {
			proxy: { get: number; thenReads: number; ownKeys: number };
			getter: number;
			thenable: number;
			coercible: { valueOf: number; toString: number };
		};
	}>(page, 'runCaptureProbe');
	expect(result.after).toEqual(result.before);
});
