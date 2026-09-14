import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState, getBrowserRuntimeState } from '../src/browser-runtime.ts';
import { expectFunction, startRuntime, withClick } from './helpers.ts';

const loadReactive = (source: string, expression: string): unknown => {
	return new Function(`${source}; return (${expression});`)();
};

describe('reactive-sparse runtime', () => {
	test('first success is recorded once; later successes are counted without journal enters', () => {
		startRuntime({ profileCosts: true, settlingMs: 5 });
		const run = expectFunction(
			loadReactive(
				`
__rasputinReg([[1,"rf_derived","$derived",3,1]]);
function derived(discount) {
  try {
    var s = __rasputinR(1), v = discount.amount;
    return s ? v : __rasputinL(1, v);
  } catch (e) {
    __rasputinT(1, e);
    throw e;
  } finally {
    __rasputinD();
  }
}
`,
				'derived',
			),
		);
		withClick(() => {
			for (let index = 0; index < 4000; index += 1) run({ amount: index });
		});
		const stats = getBrowserRuntimeState().stats;
		expect(stats.reactiveCallbackInvocations).toBe(4000);
		expect(stats.reactiveRecordedEntries).toBe(1);
		expect(stats.reactiveSparseCounted).toBe(3999);
		expect(stats.functionCallsCaptured).toBe(1);
		expect(stats.reactiveThrows).toBe(0);
		const costs = stats.costs;
		expect(costs?.reactiveRepeats).toBe(3999);
		expect((costs?.reactiveHitMs ?? 0) / 3999).toBeLessThan((costs?.enterMs ?? 1) || 1);
	});

	test('a throw after many successes still identifies the callback and prior runs', () => {
		startRuntime({ settlingMs: 5 });
		const run = expectFunction(
			loadReactive(
				`
__rasputinReg([[2,"rf_effect","$effect",8,1]]);
function effect(settings) {
  try {
    var s = __rasputinR(2);
    const theme = settings.theme;
    if (theme == null) throw new TypeError('missing theme');
    if (!s) __rasputinL(2);
    return theme;
  } catch (e) {
    __rasputinT(2, e);
    throw e;
  } finally {
    __rasputinD();
  }
}
`,
				'effect',
			),
		);
		let thrown: unknown;
		try {
			withClick(() => {
				for (let index = 0; index < 2500; index += 1) run({ theme: 'dark' });
				run({ theme: undefined });
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(TypeError);
		expect((thrown as Error).message).toBe('missing theme');
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.functions.some((fn) => fn.name === '$effect')).toBe(true);
		expect(snapshot?.functions.some((fn) => fn.captureClass === 'reactive-sparse')).toBe(true);
		const fail = snapshot?.events.find((event) => event.type === 'function_throw');
		expect(fail?.type === 'function_throw' ? fail.priorSuccessfulRuns : 0).toBeGreaterThan(2000);
		expect(getBrowserRuntimeState().stats.reactiveThrows).toBe(1);
		expect(getBrowserRuntimeState().stats.reactiveSparseCounted).toBe(2499);
	});

	test('first-sample observations stay available on the throw path', () => {
		startRuntime({ settlingMs: 5 });
		const explode = expectFunction(
			loadReactive(
				`
__rasputinReg([[3,"rf_derived_obs","$derived",4,1]]);
function derived(discount) {
  try {
    var s = __rasputinR(3), v = globalThis.__rasputinO(9, discount.amount);
    if (typeof v !== 'number') throw new TypeError('invalid discount');
    return s ? v : __rasputinL(3, v);
  } catch (e) {
    __rasputinT(3, e);
    throw e;
  } finally {
    __rasputinD();
  }
}
`,
				'derived',
			),
		);
		let thrown: unknown;
		try {
			withClick(() => explode({ amount: undefined }));
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(
			snapshot?.events.some(
				(event) => event.type === 'expression_observed' && event.value.kind === 'undefined',
			),
		).toBe(true);
		expect(snapshot?.functions.some((fn) => fn.name === '$derived')).toBe(true);
	});

	test('repeated successes do not emit observations', () => {
		startRuntime({ settlingMs: 5 });
		const run = expectFunction(
			loadReactive(
				`
__rasputinReg([[4,"rf_derived_hot","$derived",5,1]]);
function derived(discount) {
  try {
    var s = __rasputinR(4), v = globalThis.__rasputinO(11, discount.amount);
    return s ? v : __rasputinL(4, v);
  } catch (e) {
    __rasputinT(4, e);
    throw e;
  } finally {
    __rasputinD();
  }
}
`,
				'derived',
			),
		);
		withClick(() => {
			run({ amount: 1 });
			run({ amount: 2 });
			run({ amount: 3 });
		});
		expect(getBrowserRuntimeState().stats.expressionObservations).toBe(1);
		expect(getBrowserRuntimeState().stats.reactiveSparseCounted).toBe(2);
	});

	test('orphan reactiveThrow does not invent a call without enter', () => {
		startRuntime({ settlingMs: 5 });
		const run = expectFunction(
			loadReactive(
				`
__rasputinReg([[5,"rf_orphan","$derived",9,1]]);
function host() {
  const error = new Error('orphan');
  __rasputinT(5, error);
  throw error;
}
`,
				'host',
			),
		);
		let thrown: unknown;
		try {
			withClick(() => run());
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const snapshot = getBrowserErrorState(thrown);
		const throws = (snapshot?.events ?? []).filter((event) => event.type === 'function_throw');
		const enters = new Set(
			(snapshot?.events ?? [])
				.filter((event) => event.type === 'function_enter')
				.map((event) => event.callId),
		);
		expect(
			throws.every((event) => event.type === 'function_throw' && enters.has(event.callId)),
		).toBe(true);
		expect(getBrowserRuntimeState().stats.reactiveThrows).toBe(1);
	});
});
