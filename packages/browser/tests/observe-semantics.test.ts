import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState, getBrowserRuntimeState } from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadBrowserInstrumented,
	loadPlainAndBrowserInstrumented,
	startRuntime,
	withClick,
} from './helpers.ts';

const expectObject = (value: unknown): object => {
	if (typeof value !== 'object' || value === null) throw new Error('expected object');
	return value;
};

describe('observe() transparency', () => {
	test('getter call counts and assigned property reads stay identical', () => {
		startRuntime();
		const source = `
function readTwice(obj) {
  const first = obj.x;
  const second = obj.x;
  return { first, second };
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'obs-get.js',
			'readTwice',
		);
		let plainGets = 0;
		let instrumentedGets = 0;
		const plainObj = {
			get x() {
				plainGets += 1;
				return 1;
			},
		};
		const instrumentedObj = {
			get x() {
				instrumentedGets += 1;
				return 1;
			},
		};
		expect(expectFunction(instrumented)(instrumentedObj)).toEqual(expectFunction(plain)(plainObj));
		expect(plainGets).toBe(2);
		expect(instrumentedGets).toBe(2);
	});

	test('Proxy traps, optional chaining, nullish coalescing, and short-circuit match', () => {
		startRuntime();
		const source = `
function probe(obj, flag) {
  const optional = obj?.inner?.n ?? 3;
  const coalesced = obj?.missing ?? 7;
  const anded = flag && obj?.inner?.n;
  const ored = flag || obj?.inner?.n;
  return { optional, coalesced, anded, ored };
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(source, 'obs-ops.js', 'probe');
		const cases = [
			{ obj: null, flag: false },
			{ obj: undefined, flag: true },
			{ obj: { inner: null }, flag: false },
			{ obj: { inner: { n: 4 } }, flag: true },
		];
		for (const input of cases) {
			expect(expectFunction(instrumented)(input.obj, input.flag)).toEqual(
				expectFunction(plain)(input.obj, input.flag),
			);
		}

		const countGets = (run: (obj: object, flag: boolean) => unknown) => {
			let get = 0;
			const proxy = new Proxy(
				{ inner: { n: 9 } },
				{
					get(target, property, receiver) {
						get += 1;
						return Reflect.get(target, property, receiver);
					},
				},
			);
			run(proxy, true);
			return get;
		};
		expect(countGets((obj, flag) => expectFunction(instrumented)(obj, flag))).toBe(
			countGets((obj, flag) => expectFunction(plain)(obj, flag)),
		);
	});

	test('ternaries, assignments, and prefix/postfix operators are not rewritten', () => {
		startRuntime();
		const source = `
function mutate(obj, flag) {
  let chosen = flag ? obj.a : obj.b;
  obj.n = chosen;
  const post = obj.n++;
  const pre = ++obj.n;
  return { chosen, post, pre, n: obj.n };
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'obs-assign.js',
			'mutate',
		);
		expect(expectFunction(instrumented)({ a: 1, b: 2, n: 10 }, true)).toEqual(
			expectFunction(plain)({ a: 1, b: 2, n: 10 }, true),
		);
		expect(expectFunction(instrumented)({ a: 1, b: 2, n: 10 }, false)).toEqual(
			expectFunction(plain)({ a: 1, b: 2, n: 10 }, false),
		);
	});

	test('thrown getters surface the same error and never call observe', () => {
		startRuntime();
		const source = `
function read(obj) {
  const value = obj.boom;
  return value;
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(source, 'obs-throw.js', 'read');
		const error = new Error('getter failed');
		const target = {
			get boom() {
				throw error;
			},
		};
		let plainThrown: unknown;
		let instrumentedThrown: unknown;
		try {
			expectFunction(plain)(target);
		} catch (caught) {
			plainThrown = caught;
		}
		try {
			expectFunction(instrumented)(target);
		} catch (caught) {
			instrumentedThrown = caught;
		}
		expect(instrumentedThrown).toBe(error);
		expect(plainThrown).toBe(error);
	});

	test('method receiver this, Promise identity, and async property reads stay identical', async () => {
		startRuntime();
		const source = `
const obj = {
  n: 3,
  read() { return this.n },
};
async function load(box) {
  const pending = box.promise;
  const resolved = await pending;
  const value = resolved.n;
  return { pending, value, same: pending === box.promise };
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'obs-async.js',
			'{ obj, load }',
		);
		const plainApi = expectObject(plain);
		const instrumentedApi = expectObject(instrumented);
		const plainObj = expectObject(Reflect.get(plainApi, 'obj'));
		const instrumentedObj = expectObject(Reflect.get(instrumentedApi, 'obj'));
		const plainRead = Reflect.get(plainObj, 'read');
		const instrumentedRead = Reflect.get(instrumentedObj, 'read');
		if (typeof plainRead !== 'function' || typeof instrumentedRead !== 'function') {
			throw new Error('missing read');
		}
		expect(instrumentedRead.call({ n: 8 })).toBe(plainRead.call({ n: 8 }));
		expect(instrumentedRead.call(instrumentedObj)).toBe(plainRead.call(plainObj));
		const promise = Promise.resolve({ n: 4 });
		const box = { promise };
		const instrumentedLoad = Reflect.get(instrumentedApi, 'load');
		const plainLoad = Reflect.get(plainApi, 'load');
		if (typeof instrumentedLoad !== 'function' || typeof plainLoad !== 'function') {
			throw new Error('missing load');
		}
		const instrumentedResult = expectObject(await instrumentedLoad(box));
		const plainResult = expectObject(await plainLoad(box));
		expect(Reflect.get(instrumentedResult, 'value')).toBe(Reflect.get(plainResult, 'value'));
		expect(Reflect.get(instrumentedResult, 'pending')).toBe(promise);
		expect(Reflect.get(instrumentedResult, 'same')).toBe(true);
	});

	test('Symbol.toPrimitive and valueOf are not invoked by observe', () => {
		startRuntime();
		const source = `
function hold(obj) {
  const value = obj.inner;
  return value;
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'obs-coerce.js',
			'hold',
		);
		let toPrimitiveHits = 0;
		let valueOfHits = 0;
		const inner = {
			[Symbol.toPrimitive]() {
				toPrimitiveHits += 1;
				return 1;
			},
			valueOf() {
				valueOfHits += 1;
				return 2;
			},
		};
		const box = { inner };
		expect(expectFunction(instrumented)(box)).toBe(inner);
		expect(expectFunction(plain)(box)).toBe(inner);
		expect(toPrimitiveHits).toBe(0);
		expect(valueOfHits).toBe(0);
	});

	test('evaluation order of a chained property read stays a then b', () => {
		startRuntime();
		const source = `
function walk(root) {
  const value = root.a.b;
  return value;
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(source, 'obs-order.js', 'walk');
		const order: string[] = [];
		const make = () => ({
			get a() {
				order.push('a');
				return {
					get b() {
						order.push('b');
						return 1;
					},
				};
			},
		});
		expect(expectFunction(plain)(make())).toBe(1);
		const plainOrder = [...order];
		order.length = 0;
		expect(expectFunction(instrumented)(make())).toBe(1);
		expect(order).toEqual(plainOrder);
		expect(order).toEqual(['a', 'b']);
	});

	test('observed primitives appear on the failure snapshot', () => {
		startRuntime();
		const source = `
function explode(held) {
  const settings = held.settings;
  throw new TypeError('missing channel');
}
`;
		const explode = expectFunction(loadBrowserInstrumented(source, 'obs-incident.js', 'explode'));
		let thrown: unknown;
		try {
			withClick(() => explode({ id: 'proj_stale' }));
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		const observed = snapshot?.events.filter((event) => event.type === 'expression_observed');
		expect(
			observed?.some(
				(event) => event.type === 'expression_observed' && event.value.kind === 'undefined',
			),
		).toBe(true);
		expect(getBrowserRuntimeState().stats.expressionObservations).toBeGreaterThan(0);
	});
});
