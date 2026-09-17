import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState, getBrowserRuntimeState } from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadInstrumented,
	probePath,
	startRuntime,
	waitForSettling,
	withClick,
	withWindowEvent,
} from './helpers.ts';

const functionNames = (
	events: { type: string; functionId?: string }[],
	functions: { functionId: string; name: string }[],
) => {
	const names = new Map(functions.map((definition) => [definition.functionId, definition.name]));
	return events
		.filter((event) => event.type === 'function_enter')
		.map((event) => names.get(event.functionId ?? '') ?? event.functionId);
};

describe('browser causality', () => {
	test('compiled suspend/resume keeps checkout on the click execution across await', async () => {
		startRuntime({ settlingMs: 30 });
		const source = `
async function checkout(cartId) {
  const response = await Promise.resolve({ status: 200, body: cartId });
  const orderId = await Promise.resolve('ord_' + cartId);
  applyOrder(orderId);
  return orderId;
}
function applyOrder(orderId) { return orderId }
`;
		const checkout = expectFunction(loadInstrumented(source, 'causal-checkout.js', 'checkout'));
		const result = await withClick(() => checkout('cart-1'));
		expect(result).toBe('ord_cart-1');
		await waitForSettling(50);
		const state = getBrowserRuntimeState();
		expect(state.snapshots).toHaveLength(0);
		expect(state.stats.successfulExecutionsDiscarded).toBeGreaterThanOrEqual(1);
		expect(state.recent[0]?.functionNames).toEqual(
			expect.arrayContaining(['checkout', 'applyOrder']),
		);
	});

	test('a thrown error retains the causal chain and awaited values', async () => {
		startRuntime({ settlingMs: 30 });
		const source = `
async function checkout(cartId) {
  const response = await Promise.resolve('fetched');
  const payload = await Promise.resolve(cartId);
  applyOrder(payload);
  explode(payload);
}
function applyOrder(orderId) { return orderId }
function explode(orderId) { throw new TypeError('cannot read code of ' + orderId) }
`;
		const checkout = expectFunction(loadInstrumented(source, 'causal-throw.js', 'checkout'));
		let thrown: unknown;
		try {
			await withClick(() => checkout('cart-9'));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(TypeError);
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot).toBeDefined();
		const names = functionNames(snapshot?.events ?? [], snapshot?.functions ?? []);
		expect(names).toEqual(['checkout', 'applyOrder', 'explode']);
		const awaits = (snapshot?.events ?? []).filter((event) => event.type === 'awaited');
		expect(awaits).toHaveLength(2);
		expect(awaits[0]).toMatchObject({ value: { kind: 'primitive', value: 'fetched' } });
		expect(awaits[1]).toMatchObject({ value: { kind: 'primitive', value: 'cart-9' } });
		expect(snapshot?.events.find((event) => event.type === 'function_enter')?.provenance).toBe(
			'observed',
		);
		const throws = (snapshot?.events ?? []).filter((event) => event.type === 'function_throw');
		expect(throws).toHaveLength(2);
		const origin = throws.find(
			(event) =>
				event.type === 'function_throw' &&
				event.error !== undefined &&
				!('__rasputin_type' in event.error),
		);
		const propagated = throws.find(
			(event) => event.type === 'function_throw' && event.error && '__rasputin_type' in event.error,
		);
		expect(origin?.type === 'function_throw' ? origin.callId : undefined).toBeDefined();
		expect(propagated?.type === 'function_throw' ? propagated.error : undefined).toEqual({
			__rasputin_type: 'ErrorReference',
			callId: origin && origin.type === 'function_throw' ? origin.callId : -1,
		});
	});

	test('work after the settling window starts a new unlinked execution', async () => {
		startRuntime({ settlingMs: 20 });
		const source = `
function first() { return 1 }
function later() { throw new Error('late') }
`;
		const first = expectFunction(loadInstrumented(source, 'causal-late.js', 'first'));
		const later = expectFunction(loadInstrumented(source, 'causal-late.js', 'later'));
		withClick(() => first());
		await waitForSettling(50);
		let thrown: unknown;
		try {
			later();
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.kind).toBe('detached');
		expect(snapshot?.events[0]?.type === 'function_enter' && snapshot.events[0].provenance).toBe(
			'unlinked',
		);
		const state = getBrowserRuntimeState();
		expect(state.recent.some((entry) => entry.functionNames.includes('first'))).toBe(true);
	});

	test('stopPropagation does not prevent click root attribution', async () => {
		startRuntime({ settlingMs: 20 });
		const source = `
function onClick(event) {
  event.stopPropagation();
  return work(1);
}
function work(n) { return n }
`;
		const onClick = expectFunction(loadInstrumented(source, 'causal-stop.js', 'onClick'));
		const event = {
			type: 'click',
			isTrusted: true,
			stopped: false,
			stopPropagation() {
				this.stopped = true;
			},
		};
		withWindowEvent(event, () => {
			expect(onClick(event)).toBe(1);
			expect(event.stopped).toBe(true);
		});
		await waitForSettling(40);
		expect(
			getBrowserRuntimeState().recent.some((entry) => entry.functionNames.includes('work')),
		).toBe(true);
	});

	test('repeated successful calls under one parent are suppressed after three', () => {
		startRuntime({ settlingMs: 20, maxCapturedCallsPerFunction: 3 });
		const failSource = `
function many() {
  tick(1); tick(2); tick(3); tick(4); tick(5);
  throw new Error('after-ticks');
}
function tick(n) { return n }
`;
		const failMany = expectFunction(loadInstrumented(failSource, 'causal-repeat-fail.js', 'many'));
		let thrown: unknown;
		try {
			withClick(() => failMany());
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		const enters = (snapshot?.events ?? []).filter(
			(event) =>
				event.type === 'function_enter' &&
				snapshot?.functions.find((fn) => fn.functionId === event.functionId)?.name === 'tick',
		);
		expect(enters.length).toBe(3);
		expect(snapshot?.events.some((event) => event.type === 'function_calls_suppressed')).toBe(true);
	});

	test('a settling-window continuation is labelled inferred, not observed', async () => {
		startRuntime({ settlingMs: 40 });
		const source = `
function kick() { return 1 }
function follow() { return 2 }
`;
		const kick = expectFunction(loadInstrumented(source, 'causal-settle.js', 'kick'));
		const follow = expectFunction(loadInstrumented(source, 'causal-settle.js', 'follow'));
		withClick(() => kick());
		await new Promise((resolve) => setTimeout(resolve, 5));
		follow();
		await waitForSettling(60);
		const state = getBrowserRuntimeState();
		const discarded = state.recent.find((entry) => entry.functionNames.includes('kick'));
		expect(discarded?.functionNames).toEqual(expect.arrayContaining(['kick', 'follow']));
		expect(state.stats.attributionInferred).toBeGreaterThanOrEqual(1);
	});

	test('embedded plans name a function without registerIdentities', async () => {
		startRuntime();
		const source = `
async function submitCreateRecipientForm(name) {
  throw new Error('Critical: Function blocked');
}
`;
		const instrumented = instrumentBrowserSource(
			source,
			probePath('submit-create-recipient-form.js'),
			undefined,
			undefined,
			172,
			{ includePlans: true },
		);
		const submit = expectFunction(
			new Function(`${instrumented.code}; return submitCreateRecipientForm;`)(),
		);
		let thrown: unknown;
		try {
			await withClick(() => submit('Pierre Mingels'));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.functions.some((fn) => fn.name === 'submitCreateRecipientForm')).toBe(true);
		expect(snapshot?.functions.some((fn) => fn.functionId === '172.0')).toBe(true);
		expect(
			snapshot?.functions.find((fn) => fn.functionId === '172.0')?.packageRelativePath,
		).toContain('submit-create-recipient-form.js');
	});
});
