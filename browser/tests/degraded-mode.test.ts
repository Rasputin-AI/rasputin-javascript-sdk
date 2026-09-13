import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState, getBrowserRuntimeState } from '../src/browser-runtime.ts';
import type { FunctionEnterEvent } from '../src/browser-runtime-types.ts';
import {
	expectFunction,
	loadBrowserInstrumented,
	loadPlainAndBrowserInstrumented,
	startRuntime,
	withClick,
} from './helpers.ts';

const throwThrough = (run: () => unknown): unknown => {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error('expected throw');
};

describe('degraded-mode correctness', () => {
	test('error after helpers-sparse keeps throw identity, failing function, and adjacent observe', () => {
		startRuntime({ maxStructuralEvents: 240, maxValueEvents: 80 });
		const source = `
const noisyHelper = (n) => n + 1;
function explode(project) {
  for (let index = 0; index < 200; index++) noisyHelper(index);
  const settings = project.settings;
  throw new Error('boom');
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'degrade-after-heavy.js',
			'explode',
		);
		const project = { settings: undefined };
		const plainError = throwThrough(() => expectFunction(plain)(project));
		const instrumentedError = throwThrough(() =>
			withClick(() => expectFunction(instrumented)(project)),
		);
		expect(instrumentedError).toBeInstanceOf(Error);
		expect((instrumentedError as Error).message).toBe((plainError as Error).message);
		expect((instrumentedError as Error).message).toBe('boom');
		const snapshot = getBrowserErrorState(instrumentedError);
		expect(snapshot?.captureProfile).toBe('helpers-sparse');
		expect(snapshot?.captureMode).toBe('structure');
		expect(snapshot?.provenanceNotes).toContain('capture profile: helpers-sparse');
		expect(snapshot?.events.some((event) => event.type === 'function_throw')).toBe(true);
		expect(snapshot?.functions.some((fn) => fn.name === 'explode')).toBe(true);
		expect(
			snapshot?.events.some(
				(event) => event.type === 'expression_observed' && event.value.kind === 'undefined',
			),
		).toBe(true);
		const noisyEnters =
			snapshot?.events.filter((event) => {
				if (event.type !== 'function_enter') return false;
				const identity = snapshot.functions.find((fn) => fn.functionId === event.functionId);
				return identity?.name === 'noisyHelper';
			}) ?? [];
		expect(noisyEnters.length).toBeLessThanOrEqual(3);
		expect(getBrowserRuntimeState().stats.repeatedCallsSuppressed).toBeGreaterThan(100);
	});

	test('a different parent still gets one recorded example of the same helper', () => {
		startRuntime({ maxStructuralEvents: 80, maxValueEvents: 80, maxCapturedCallsPerFunction: 3 });
		const source = `
function normalize(data) {
  return data.id;
}
function renderCart() {
  normalize({ id: 'cart-a' });
  normalize({ id: 'cart-b' });
  normalize({ id: 'cart-c' });
  return 'cart';
}
function submitOrder() {
  const id = normalize({ id: 'order-9' });
  throw new Error(id);
}
function run() {
  renderCart();
  submitOrder();
}
`;
		const run = expectFunction(loadBrowserInstrumented(source, 'degrade-parent.js', 'run'));
		const thrown = throwThrough(() => withClick(() => run()));
		expect((thrown as Error).message).toBe('order-9');
		const snapshot = getBrowserErrorState(thrown);
		const normalizeId = snapshot?.functions.find((fn) => fn.name === 'normalize')?.functionId;
		const submitId = snapshot?.functions.find((fn) => fn.name === 'submitOrder')?.functionId;
		const renderId = snapshot?.functions.find((fn) => fn.name === 'renderCart')?.functionId;
		const normalizeEnters =
			snapshot?.events.filter(
				(event): event is FunctionEnterEvent =>
					event.type === 'function_enter' && event.functionId === normalizeId,
			) ?? [];
		expect(normalizeEnters.length).toBeGreaterThanOrEqual(2);
		expect(normalizeEnters.some((event) => event.parentCallId !== undefined)).toBe(true);
		const submitEnter = snapshot?.events.find(
			(event): event is FunctionEnterEvent =>
				event.type === 'function_enter' && event.functionId === submitId,
		);
		const renderEnter = snapshot?.events.find(
			(event): event is FunctionEnterEvent =>
				event.type === 'function_enter' && event.functionId === renderId,
		);
		expect(normalizeEnters.some((event) => event.parentCallId === submitEnter?.callId)).toBe(true);
		expect(normalizeEnters.some((event) => event.parentCallId === renderEnter?.callId)).toBe(true);
		expect(
			snapshot?.events.some(
				(event) =>
					event.type === 'expression_observed' &&
					event.value.kind === 'primitive' &&
					event.value.value === 'order-9',
			),
		).toBe(true);
	});
});
