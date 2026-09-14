import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState, getBrowserRuntimeState } from '../src/browser-runtime.ts';
import type { ExecutionSnapshot } from '../src/browser-runtime-types.ts';
import {
	expectFunction,
	loadBrowserInstrumented,
	loadInstrumented,
	startRuntime,
	waitForSettling,
	withClick,
} from './helpers.ts';

const functionName = (snapshot: ExecutionSnapshot, functionId: string): string =>
	snapshot.functions.find((fn) => fn.functionId === functionId)?.name ?? functionId;

const observedChildren = (snapshot: ExecutionSnapshot, parentName: string): string[] => {
	const parent = snapshot.events.find(
		(event) =>
			event.type === 'function_enter' && functionName(snapshot, event.functionId) === parentName,
	);
	if (parent?.type !== 'function_enter') return [];
	return snapshot.events.flatMap((event) => {
		if (event.type !== 'function_enter' || event.parentCallId !== parent.callId) return [];
		if (event.provenance !== 'observed') return [];
		return [functionName(snapshot, event.functionId)];
	});
};

const namesOn = (snapshot: ExecutionSnapshot | undefined): string[] =>
	snapshot?.functions.map((fn) => fn.name) ?? [];

describe('unified carrier overlap', () => {
	test('a second click is never an observed child of a suspended full async execution', async () => {
		startRuntime({ settlingMs: 20, holdMs: 2_000 });
		let release: ((value: string) => void) | undefined;
		const gate = new Promise<string>((resolve) => {
			release = resolve;
		});
		const source = `
async function fanout(gate) {
  const token = await gate;
  throw new Error('A:' + token);
}
function other() { return 'B' }
`;
		const fanout = expectFunction(loadInstrumented(source, 'carrier-full.js', 'fanout'));
		const other = expectFunction(loadInstrumented(source, 'carrier-full.js', 'other'));
		const first = withClick(() => fanout(gate));
		expect(getBrowserRuntimeState().open).toHaveLength(1);
		const second = withClick(() => other());
		expect(second).toBe('B');
		expect(getBrowserRuntimeState().open.length).toBeGreaterThanOrEqual(1);
		release?.('one');
		let thrown: unknown;
		try {
			await first;
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toBe('A:one');
		const snapshot = getBrowserErrorState(thrown);
		expect(namesOn(snapshot)).toContain('fanout');
		expect(namesOn(snapshot)).not.toContain('other');
		expect(observedChildren(snapshot!, 'fanout')).not.toContain('other');
		expect(
			snapshot?.events.some(
				(event) =>
					event.type === 'function_enter' &&
					event.provenance === 'observed' &&
					functionName(snapshot, event.functionId) === 'other',
			),
		).toBe(false);
		await waitForSettling(40);
	});

	test('repeat-suppressed async helpers do not leave ambient observed context across await', async () => {
		startRuntime({ settlingMs: 20, holdMs: 2_000, maxCapturedCallsPerFunction: 3 });
		let release: ((value: string) => void) | undefined;
		const gate = new Promise<string>((resolve) => {
			release = resolve;
		});
		const source = `
async function helper(gate) {
  return await gate;
}
async function fanout(gate) {
  await helper(gate);
  await helper(gate);
  await helper(gate);
  await helper(gate);
  throw new Error('A-done');
}
function other() { return 'B' }
`;
		const fanout = expectFunction(loadInstrumented(source, 'carrier-repeat.js', 'fanout'));
		const other = expectFunction(loadInstrumented(source, 'carrier-repeat.js', 'other'));
		const first = withClick(() => fanout(gate));
		expect(getBrowserRuntimeState().open).toHaveLength(1);
		expect(withClick(() => other())).toBe('B');
		release?.('go');
		let thrown: unknown;
		try {
			await first;
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(namesOn(snapshot)).toContain('fanout');
		expect(namesOn(snapshot)).not.toContain('other');
		expect(observedChildren(snapshot!, 'fanout')).not.toContain('other');
		expect(observedChildren(snapshot!, 'helper')).not.toContain('other');
	});

	test('structure async repeats keep the same suspend/resume carrier rules', async () => {
		startRuntime({ settlingMs: 20, holdMs: 2_000 });
		let release: ((value: string) => void) | undefined;
		const gate = new Promise<string>((resolve) => {
			release = resolve;
		});
		const source = `
const isIncomplete = async (value) => value.status === 'partial';
async function fanout(gate) {
  await isIncomplete({ status: 'partial' });
  await isIncomplete({ status: 'partial' });
  await isIncomplete({ status: 'partial' });
  await isIncomplete({ status: 'partial' });
  const token = await gate;
  throw new Error('struct:' + token);
}
function other() { return 'B' }
`;
		const fanout = expectFunction(loadBrowserInstrumented(source, 'carrier-struct.js', 'fanout'));
		const other = expectFunction(loadBrowserInstrumented(source, 'carrier-struct.js', 'other'));
		const first = withClick(() => fanout(gate));
		expect(withClick(() => other())).toBe('B');
		release?.('x');
		let thrown: unknown;
		try {
			await first;
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.functions.find((fn) => fn.name === 'isIncomplete')?.captureClass).toBe(
			'structure',
		);
		expect(namesOn(snapshot)).not.toContain('other');
		expect(observedChildren(snapshot!, 'fanout')).not.toContain('other');
	});

	test('sparse async and throw after resume stay on the original execution only', async () => {
		startRuntime({ settlingMs: 20, holdMs: 2_000, maxCapturedCallsPerFunction: 1 });
		let release: ((value: string) => void) | undefined;
		const gate = new Promise<string>((resolve) => {
			release = resolve;
		});
		const source = `
async function helper(gate, fail) {
  const token = await gate;
  if (fail) throw new Error('after-resume');
  return token;
}
async function fanout(gate) {
  await helper(gate, false);
  await helper(gate, true);
}
function other() { return 'B' }
`;
		const fanout = expectFunction(loadInstrumented(source, 'carrier-sparse.js', 'fanout'));
		const other = expectFunction(loadInstrumented(source, 'carrier-sparse.js', 'other'));
		const first = withClick(() => fanout(gate));
		expect(withClick(() => other())).toBe('B');
		release?.('go');
		let thrown: unknown;
		try {
			await first;
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toBe('after-resume');
		const snapshot = getBrowserErrorState(thrown);
		expect(namesOn(snapshot)).toContain('helper');
		expect(namesOn(snapshot)).not.toContain('other');
		expect(observedChildren(snapshot!, 'fanout')).not.toContain('other');
	});

	test('nested reactive-sparse repeats do not leak an observed parent to a later click', async () => {
		startRuntime({ settlingMs: 20, holdMs: 2_000 });
		let release: ((value: string) => void) | undefined;
		const gate = new Promise<string>((resolve) => {
			release = resolve;
		});
		const api = new Function(
			`
__rasputinReg([[21,"rf_outer","$derived",1,1],[22,"rf_inner","$effect",2,1]]);
async function fanout(gate, inner) {
  try {
    var s = __rasputinR(21);
    inner();
    inner();
    const token = await gate;
    if (!s) __rasputinL(21);
    throw new Error('reactive:' + token);
  } catch (e) {
    __rasputinT(21, e);
    throw e;
  } finally {
    __rasputinD();
  }
}
function inner() {
  try {
    var s = __rasputinR(22);
    if (!s) __rasputinL(22);
  } catch (e) {
    __rasputinT(22, e);
    throw e;
  } finally {
    __rasputinD();
  }
}
function other() { return 'B' }
return { fanout, inner, other };
`,
		)() as {
			fanout: (gate: Promise<string>, inner: () => unknown) => Promise<unknown>;
			inner: () => unknown;
			other: () => string;
		};
		const first = withClick(() => api.fanout(gate, api.inner));
		expect(withClick(() => api.other())).toBe('B');
		release?.('x');
		let thrown: unknown;
		try {
			await first;
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(namesOn(snapshot)).toContain('$derived');
		expect(namesOn(snapshot)).not.toContain('other');
		expect(observedChildren(snapshot!, '$derived')).not.toContain('other');
		expect(observedChildren(snapshot!, '$effect')).not.toContain('other');
	});

	test('reactive inside reactive pops only the frame it pushed', () => {
		startRuntime({ settlingMs: 5 });
		const api = new Function(
			`
__rasputinReg([[31,"rf_outer","$derived",1,1],[32,"rf_inner","$derived",2,1]]);
function outer(inner, n) {
  try {
    var s = __rasputinR(31);
    inner(n);
    if (!s) __rasputinL(31);
    return n;
  } catch (e) {
    __rasputinT(31, e);
    throw e;
  } finally {
    __rasputinD();
  }
}
function inner(n) {
  try {
    var s = __rasputinR(32);
    if (n < 0) throw new Error('inner-fail');
    if (!s) __rasputinL(32);
    return n;
  } catch (e) {
    __rasputinT(32, e);
    throw e;
  } finally {
    __rasputinD();
  }
}
return { outer, inner };
`,
		)() as {
			outer: (inner: (n: number) => unknown, n: number) => number;
			inner: (n: number) => number;
		};
		withClick(() => {
			api.outer(api.inner, 1);
			api.outer(api.inner, 2);
			api.outer(api.inner, 3);
		});
		let thrown: unknown;
		try {
			withClick(() => api.outer(api.inner, -1));
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toBe('inner-fail');
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.functions.some((fn) => fn.name === '$derived')).toBe(true);
		expect(snapshot?.events.some((event) => event.type === 'function_throw')).toBe(true);
	});
});
