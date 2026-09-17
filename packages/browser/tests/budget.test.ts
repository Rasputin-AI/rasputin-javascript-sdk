import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState, getBrowserRuntimeState } from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadBrowserInstrumented,
	loadInstrumented,
	startRuntime,
	withClick,
} from './helpers.ts';

describe('split structural and value budgets', () => {
	test('keeps the throw when ordinary enter/exit events are truncated', () => {
		startRuntime({
			maxStructuralEvents: 6,
			maxValueEvents: 80,
			maxCapturedCallsPerFunction: 100,
		});
		const source = `
function leaf() { return 1 }
function boom(n) {
  if (n <= 0) throw new Error('done');
  leaf();
  return boom(n - 1);
}
`;
		const boom = expectFunction(loadInstrumented(source, 'budget-struct.js', 'boom'));
		let thrown: unknown;
		try {
			withClick(() => boom(12));
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.events.some((event) => event.type === 'function_throw')).toBe(true);
		expect(snapshot?.provenanceNotes).toContain('structural events truncated');
		expect(snapshot?.partial).toBe(true);
	});

	test('omits later values while keeping causal structure', () => {
		startRuntime({
			maxStructuralEvents: 80,
			maxValueEvents: 2,
			maxCapturedCallsPerFunction: 100,
		});
		const source = `
function step(n) { return n }
function explode() {
  step(1);
  step(2);
  step(3);
  throw new Error('boom');
}
`;
		const explode = expectFunction(loadInstrumented(source, 'budget-values.js', 'explode'));
		let thrown: unknown;
		try {
			withClick(() => explode());
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(
			snapshot?.events.filter((event) => event.type === 'function_enter').length,
		).toBeGreaterThan(2);
		expect(snapshot?.provenanceNotes).toContain('value observations omitted');
		expect(
			snapshot?.events.some((event) => event.type === 'function_enter' && event.args === undefined),
		).toBe(true);
	});

	test('structure-classified helpers keep one example then suppress before capture', () => {
		startRuntime({ maxStructuralEvents: 80, maxValueEvents: 80 });
		const source = `
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
function explode(items) {
  for (const item of items) isRecord(item);
  throw new Error('done');
}
`;
		const explode = expectFunction(loadBrowserInstrumented(source, 'budget-repeat.js', 'explode'));
		let thrown: unknown;
		try {
			withClick(() => explode([{}, {}, {}, {}]));
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		const enters = snapshot?.events.filter((event) => event.type === 'function_enter') ?? [];
		const isRecordEnters = enters.filter((event) => {
			const identity = snapshot?.functions.find((fn) => fn.functionId === event.functionId);
			return identity?.name === 'isRecord';
		});
		expect(isRecordEnters).toHaveLength(1);
		expect(isRecordEnters[0]?.args).toBeUndefined();
		const isRecordExit = snapshot?.events.find(
			(event) => event.type === 'function_exit' && event.callId === isRecordEnters[0]?.callId,
		);
		expect(
			isRecordExit && isRecordExit.type === 'function_exit' ? isRecordExit.returnValue : undefined,
		).toEqual({ kind: 'primitive', value: true });
		expect(snapshot?.events.some((event) => event.type === 'function_calls_suppressed')).toBe(true);
		expect(snapshot?.functions.find((fn) => fn.name === 'isRecord')?.captureClass).toBe(
			'structure',
		);
	});

	test('a later throw inside a repeat-suppressed structure helper is still identified', () => {
		startRuntime({ maxStructuralEvents: 80, maxValueEvents: 80 });
		const source = `
const isIncomplete = (value) => value.status === 'partial' || value.status === 'unavailable';
function explode() {
  isIncomplete({ status: 'ok' });
  isIncomplete({ status: 'ok' });
  isIncomplete({ status: 'ok' });
  isIncomplete(null);
}
`;
		const explode = expectFunction(
			loadBrowserInstrumented(source, 'budget-sparse-throw.js', 'explode'),
		);
		let thrown: unknown;
		try {
			withClick(() => explode());
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.events.some((event) => event.type === 'function_throw')).toBe(true);
		expect(snapshot?.functions.some((fn) => fn.name === 'isIncomplete')).toBe(true);
	});

	test('adaptive values-off is labelled before later value work', () => {
		startRuntime({
			maxStructuralEvents: 400,
			maxValueEvents: 80,
			maxCapturedCallsPerFunction: 100,
		});
		const source = `
function tick(box) {
  const value = box.n;
  return value;
}
function explode() {
  for (let index = 0; index < 80; index++) tick({ n: index });
  throw new Error('done');
}
`;
		const explode = expectFunction(
			loadBrowserInstrumented(source, 'budget-adaptive.js', 'explode'),
		);
		let thrown: unknown;
		try {
			withClick(() => explode());
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.captureProfile).toBe('values-off');
		expect(snapshot?.provenanceNotes).toContain('capture profile: values-off');
		expect(snapshot?.events.some((event) => event.type === 'function_throw')).toBe(true);
	});

	test('valueless structure traffic does not trigger values-off before a business payload', () => {
		startRuntime({
			maxStructuralEvents: 400,
			maxValueEvents: 80,
			maxCapturedCallsPerFunction: 100,
		});
		const source = `
const hold = (value) => value;
function explode() {
  for (let index = 0; index < 80; index++) hold({});
  const payload = { recipient: { id: 'rec_1', name: 'Ada' }, success: true };
  boom(payload);
}
function boom(value) { throw new Error('done'); }
`;
		const explode = expectFunction(
			loadBrowserInstrumented(source, 'budget-structure-values-off.js', 'explode'),
		);
		let thrown: unknown;
		try {
			withClick(() => explode());
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.captureProfile).not.toBe('values-off');
		expect(snapshot?.provenanceNotes ?? []).not.toContain('capture profile: values-off');
		const boom = snapshot?.events.find((event) => {
			if (event.type !== 'function_enter') return false;
			return snapshot.functions.find((fn) => fn.functionId === event.functionId)?.name === 'boom';
		});
		expect(boom && boom.type === 'function_enter' ? boom.args?.[0] : undefined).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'success', value: { kind: 'primitive', value: true } },
				{
					key: 'recipient',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
						]),
					},
				},
			]),
		});
	});

	test('root-level repeat-suppressed helpers settle instead of leaking executions', async () => {
		startRuntime({ settlingMs: 15, holdMs: 2_000, maxStructuralEvents: 80, maxValueEvents: 80 });
		const isRecord = expectFunction(
			loadBrowserInstrumented(
				`
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
`,
				'budget-leak.js',
				'isRecord',
			),
		);
		for (let index = 0; index < 20; index += 1) isRecord({});
		await new Promise((resolve) => setTimeout(resolve, 40));
		const state = getBrowserRuntimeState();
		expect(state.open.length).toBe(0);
		expect(state.stats.peakActiveExecutions).toBeLessThan(4);
	});
});
