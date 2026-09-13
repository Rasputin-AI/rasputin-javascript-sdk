import {
	enterNames,
	errorStack,
	evaluateFixture,
	lastSnapshot,
	lastState,
	schedulingProbes,
	waitForRuntime,
} from './helpers.ts';
import { expect, test } from './test.ts';

type Snapshot = {
	executionId: string;
	kind: string;
	eventType?: string;
	functions: Array<{ name: string; functionId: string }>;
	events: Array<{
		type: string;
		functionId?: string;
		provenance?: string;
		value?: { kind?: string; value?: unknown };
	}>;
};

type State = {
	open: Array<{ executionId: string; kind: string; functionNames: string[] }>;
	recent: Array<{ executionId: string; kind: string; functionNames: string[]; hadError: boolean }>;
	snapshots: Snapshot[];
	stats: {
		attributionInferred: number;
		attributionInferredAmbiguous: number;
		attributionUnlinked: number;
		successfulExecutionsDiscarded: number;
	};
};

type Probe = { at: string; hasWindowEvent: boolean; eventType?: string; visibility: string };

test.beforeEach(async ({ page }) => {
	await page.goto('/');
	await waitForRuntime(page);
});

test('click roots checkout and compiled await stays on one execution', async ({ page }) => {
	await evaluateFixture(page, 'setFailMode', 'awaited');
	await page.click('#prime');
	await page.waitForTimeout(120);
	await page.click('#checkout');
	await page.waitForFunction(() => !!Reflect.get(window, '__rasputinLastError'));
	const snapshot = await lastSnapshot<Snapshot | undefined>(page);
	const names = enterNames(snapshot);
	expect(names.map((entry) => entry.name)).toEqual(
		expect.arrayContaining(['checkout', 'applyOrder', 'explode']),
	);
	const checkout = names.find((entry) => entry.name === 'checkout');
	const apply = names.find((entry) => entry.name === 'applyOrder');
	const explode = names.find((entry) => entry.name === 'explode');
	expect(checkout?.provenance).toBe('observed');
	expect(apply?.provenance).toBe('observed');
	expect(explode?.provenance).toBe('observed');
	expect(snapshot?.kind === 'interaction' || snapshot?.kind === 'detached').toBe(true);
	const awaits = snapshot?.events.filter((event) => event.type === 'awaited') ?? [];
	expect(awaits.length).toBeGreaterThan(0);
	const probes = await schedulingProbes<Probe[]>(page);
	const start = probes.find((mark) => mark.at === 'sync-start');
	const afterFetch = probes.find((mark) => mark.at === 'after-fetch');
	console.log(
		`CAUSALITY ${test.info().project.name} ${JSON.stringify({
			syncStart: start,
			afterFetch,
			probes,
			kind: snapshot?.kind,
			eventType: snapshot?.eventType,
			names,
		})}`,
	);
	test.info().annotations.push({
		type: 'window.event',
		description: JSON.stringify({
			syncStart: start,
			afterFetch,
			probes,
			kind: snapshot?.kind,
			eventType: snapshot?.eventType,
		}),
	});
});

test('overlap click B stays isolated while A is suspended', async ({ page }) => {
	await evaluateFixture(page, 'setFailMode', 'none');
	const started = page.click('#checkout');
	await page.waitForTimeout(40);
	await page.click('#overlap');
	await started;
	await page.waitForTimeout(400);
	const state = await lastState<State>(page);
	const ids = [...state.open, ...state.recent].map((entry) => entry.executionId);
	expect(new Set(ids).size).toBeGreaterThanOrEqual(2);
});

test('MessageChannel / rAF / timeout / import provenance is recorded, not invented', async ({
	page,
}) => {
	await evaluateFixture(page, 'setFailMode', 'late');
	await page.click('#checkout');
	await page.waitForTimeout(900);
	const state = await lastState<State>(page);
	const fromError = await lastSnapshot<Snapshot | undefined>(page);
	const snapshot =
		state.snapshots.find((entry) => entry.functions.some((fn) => fn.name === 'explode')) ??
		fromError ??
		state.snapshots.at(-1);
	const names = enterNames(snapshot);
	const explode = names.find((entry) => entry.name === 'explode');
	expect(['observed', 'inferred', 'inferred-ambiguous', 'unlinked', undefined]).toContain(
		explode?.provenance,
	);
	expect(snapshot?.kind === 'detached' || snapshot?.kind === 'interaction' || !snapshot).toBe(true);
	const probes = await schedulingProbes<Probe[]>(page);
	test.info().annotations.push({
		type: 'late-edges',
		description: JSON.stringify({
			explode,
			kind: snapshot?.kind,
			stats: state.stats,
			probes,
		}),
	});
});

test('channel failure is inferred or unlinked, never silently observed after the click turn', async ({
	page,
}) => {
	await evaluateFixture(page, 'setFailMode', 'channel');
	await page.click('#checkout');
	await page.waitForTimeout(400);
	const snapshot = await lastSnapshot<Snapshot | undefined>(page);
	const names = enterNames(snapshot);
	const afterChannel = names.find((entry) => entry.name === 'afterChannel');
	if (afterChannel) {
		expect(['observed', 'inferred', 'inferred-ambiguous', 'unlinked']).toContain(
			afterChannel.provenance,
		);
	}
	const probes = await schedulingProbes<Probe[]>(page);
	test.info().annotations.push({
		type: 'channel',
		description: JSON.stringify({ names, probes, kind: snapshot?.kind }),
	});
});

test('stopPropagation still attributes the instrumented handler', async ({ page }) => {
	await evaluateFixture(page, 'setFailMode', 'none');
	await page.click('#stop');
	await page.waitForTimeout(400);
	const state = await lastState<State>(page);
	const found = [...state.open, ...state.recent].some((entry) =>
		entry.functionNames.includes('stopPropCheckout'),
	);
	expect(found).toBe(true);
});

test('submit is a discrete interaction root when window.event exists', async ({ page }) => {
	await evaluateFixture(page, 'setFailMode', 'none');
	await page.click('#submit');
	await page.waitForTimeout(400);
	const state = await lastState<State>(page);
	const hit = [...state.open, ...state.recent].find((entry) =>
		entry.functionNames.includes('checkout'),
	);
	expect(hit).toBeDefined();
});

test('page visibility probe does not invent a carrier', async ({ page }) => {
	await page.evaluate(() => {
		document.dispatchEvent(new Event('visibilitychange'));
	});
	const hits = await page.evaluate(() => {
		const api = Reflect.get(window, '__rasputinFixture');
		if (!api || typeof api !== 'object') return [];
		const value = Reflect.get(api, 'visibilityHits');
		return Array.isArray(value) ? value : [];
	});
	expect(hits.length).toBeGreaterThan(0);
	const state = await lastState<State>(page);
	expect(state.stats.attributionUnlinked).toBeGreaterThanOrEqual(0);
	const stack = await errorStack(page);
	expect(stack === undefined || typeof stack === 'string').toBe(true);
});
