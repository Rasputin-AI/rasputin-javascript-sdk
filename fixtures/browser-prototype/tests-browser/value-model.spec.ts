import { enterNames, lastSnapshot, lastState, waitForRuntime } from './helpers.ts';
import { expect, test } from './test.ts';

type Captured =
	| { kind: 'primitive'; value: string | number | boolean }
	| { kind: 'struct'; entries?: Array<{ key: string; value: Captured }> }
	| { kind: 'opaque'; jsType?: string };

type Snapshot = {
	functions: Array<{ name: string; functionId: string }>;
	events: Array<{
		type: string;
		functionId?: string;
		args?: Captured[];
	}>;
};

type State = {
	stats: {
		peakActiveEstimatedBytes: number;
		functionCallsObserved: number;
		functionCallsCaptured: number;
	};
};

const recipientFrom = (value: Captured | undefined): Captured | undefined => {
	if (value?.kind !== 'struct' || !value.entries) return undefined;
	return value.entries.find((entry) => entry.key === 'recipient')?.value;
};

test('client.post recipient payload is expandable after a covered JSON producer', async ({
	page,
}) => {
	const started = Date.now();
	await page.goto('/');
	const landingMs = Date.now() - started;
	await waitForRuntime(page);
	await page.evaluate(() => {
		Reflect.deleteProperty(globalThis, '__rasputinLastError');
	});
	const clickStarted = Date.now();
	await page.click('#recipient');
	await page.waitForFunction(() => {
		const error = Reflect.get(window, '__rasputinLastError');
		const runtime = Reflect.get(window, '__rasputinRuntime');
		if (!error || !runtime || typeof runtime !== 'object' || !('getErrorState' in runtime))
			return false;
		const getErrorState = Reflect.get(runtime, 'getErrorState');
		if (typeof getErrorState !== 'function') return false;
		const snapshot = getErrorState(error);
		if (!snapshot || typeof snapshot !== 'object' || !('functions' in snapshot)) return false;
		const functions = Reflect.get(snapshot, 'functions');
		return (
			Array.isArray(functions) &&
			functions.some((fn) => fn && typeof fn === 'object' && Reflect.get(fn, 'name') === 'explode')
		);
	});
	const clickMs = Date.now() - clickStarted;
	const snapshot = await lastSnapshot<Snapshot | undefined>(page);
	const state = await lastState<State>(page);
	const names = enterNames(snapshot);
	expect(names.map((entry) => entry.name)).toEqual(
		expect.arrayContaining(['explodeRecipient', 'submitRecipient', 'explode']),
	);
	expect(names.some((entry) => entry.name === 'readEnvelope')).toBe(false);
	const explode = snapshot?.events.find((event) => {
		if (event.type !== 'function_enter') return false;
		return snapshot.functions.find((fn) => fn.functionId === event.functionId)?.name === 'explode';
	});
	const recipient = recipientFrom(explode?.args?.[0]);
	expect(recipient).toMatchObject({
		kind: 'struct',
		entries: expect.arrayContaining([
			{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
			{ key: 'name', value: { kind: 'primitive', value: 'Pierre Mingels' } },
			{ key: 'wallet_address', value: { kind: 'primitive', value: '0x000000...' } },
		]),
	});
	const payloadBytes = snapshot ? new TextEncoder().encode(JSON.stringify(snapshot)).length : 0;
	console.log(
		`VALUE_MODEL ${test.info().project.name} ${JSON.stringify({
			landingMs,
			clickMs,
			peakActiveEstimatedBytes: state.stats.peakActiveEstimatedBytes,
			runtimeStateBytes: payloadBytes,
			functionCallsObserved: state.stats.functionCallsObserved,
			functionCallsCaptured: state.stats.functionCallsCaptured,
		})}`,
	);
});
