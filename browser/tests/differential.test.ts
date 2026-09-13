import { describe, expect, test } from 'bun:test';
import { expectFunction, loadPlainAndInstrumented, startRuntime } from './helpers.ts';

const expectObject = (value: unknown): object => {
	if (typeof value !== 'object' || value === null) throw new Error('expected object');
	return value;
};

const callMethod = (target: object, name: string, ...args: unknown[]) => {
	const method = Reflect.get(target, name);
	if (typeof method !== 'function') throw new Error(`expected method ${name}`);
	return method.apply(target, args);
};

const isPromise = (value: unknown): value is Promise<unknown> =>
	typeof value === 'object' && value !== null && typeof Reflect.get(value, 'then') === 'function';

const settlementIndex = async (run: () => unknown): Promise<number | 'sync'> => {
	const order: Array<string | number> = [];
	const pending = run();
	if (!isPromise(pending)) return 'sync';
	pending.then(
		() => order.push('p'),
		() => order.push('p'),
	);
	let chain = Promise.resolve();
	for (let index = 0; index < 6; index++) {
		chain = chain.then(() => {
			order.push(index);
		});
	}
	await chain;
	if (!order.includes('p')) await new Promise((resolve) => setTimeout(resolve, 0));
	return order.indexOf('p');
};

const thenOrder = async (run: () => unknown): Promise<string> => {
	const order: string[] = [];
	const pending = run();
	if (!isPromise(pending)) return 'sync';
	pending.then(
		() => order.push('f'),
		() => order.push('f'),
	);
	Promise.resolve().then(() => order.push('t'));
	queueMicrotask(() => order.push('q'));
	await Promise.resolve();
	await Promise.resolve();
	if (order.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
	return order.join(',');
};

describe('browser differential semantics', () => {
	test('return values, thrown identity, and this stay identical', () => {
		startRuntime();
		const source = `
const obj = {
  value: 7,
  add(n) { return this.value + n },
  fail(err) { throw err },
};
`;
		const { plain, instrumented } = loadPlainAndInstrumented(source, 'diff-this.js', 'obj');
		const error = new Error('same');
		expect(callMethod(expectObject(instrumented), 'add', 3)).toBe(
			callMethod(expectObject(plain), 'add', 3),
		);
		expect(callMethod(expectObject(instrumented), 'add', 3)).toBe(10);
		let plainThrown: unknown;
		let instrumentedThrown: unknown;
		try {
			callMethod(expectObject(plain), 'fail', error);
		} catch (caught) {
			plainThrown = caught;
		}
		try {
			callMethod(expectObject(instrumented), 'fail', error);
		} catch (caught) {
			instrumentedThrown = caught;
		}
		expect(instrumentedThrown).toBe(error);
		expect(instrumentedThrown).toBe(plainThrown);
	});

	test('returned Promise identity is unchanged for sync returns', () => {
		startRuntime();
		const shared = Promise.resolve(1);
		const { plain, instrumented } = loadPlainAndInstrumented(
			`function keep(p) { return p }`,
			'diff-promise-id.js',
			'keep',
		);
		expect(expectFunction(instrumented)(shared)).toBe(shared);
		expect(expectFunction(plain)(shared)).toBe(shared);
		expect(expectFunction(instrumented)(shared)).toBe(expectFunction(plain)(shared));
	});

	test('async functions wrap returned promises the same way as uninstrumented code', async () => {
		startRuntime();
		const shared = Promise.resolve(1);
		const { plain, instrumented } = loadPlainAndInstrumented(
			`async function keep(p) { return p }`,
			'diff-async-promise-id.js',
			'keep',
		);
		const instrumentedResult = expectFunction(instrumented)(shared);
		const plainResult = expectFunction(plain)(shared);
		expect(instrumentedResult).not.toBe(shared);
		expect(plainResult).not.toBe(shared);
		expect(await instrumentedResult).toBe(1);
		expect(await plainResult).toBe(1);
	});

	test('Promise.race and microtask settlement match uninstrumented code', async () => {
		startRuntime();
		const cases = [
			[`async function f(){ return 1 }`, 'f'],
			[`async function f(){ return await Promise.resolve(2) }`, 'f'],
			[`async function f(){ return Promise.resolve(2) }`, 'f'],
			[
				`async function f(){ return new Promise((resolve) => queueMicrotask(() => resolve(3))) }`,
				'f',
			],
			[`async function f(){ throw new Error('before') }`, 'f'],
			[`async function f(){ await Promise.resolve(); throw new Error('after') }`, 'f'],
			[
				`async function f(){ try { await Promise.reject(new Error('x')) } catch { return 1 } }`,
				'f',
			],
			[`async function f(){ await Promise.reject(new Error('x')) }`, 'f'],
			[
				`async function f(){ try { return await Promise.resolve(1) } finally { await Promise.resolve() } }`,
				'f',
			],
		] as const;
		for (const [source, name] of cases) {
			const { plain, instrumented } = loadPlainAndInstrumented(
				source,
				`diff-${name}-${source.length}.js`,
				name,
			);
			const plainRun = expectFunction(plain);
			const instrumentedRun = expectFunction(instrumented);
			expect(await settlementIndex(instrumentedRun), source).toBe(await settlementIndex(plainRun));
			expect(await thenOrder(instrumentedRun), source).toBe(await thenOrder(plainRun));
		}
	});

	test('Promise.race prefers the same winner as the uninstrumented function', async () => {
		startRuntime();
		const { plain, instrumented } = loadPlainAndInstrumented(
			`async function inst(){ return 'inst' }`,
			'diff-race.js',
			'inst',
		);
		expect(await Promise.race([expectFunction(instrumented)(), Promise.resolve('other')])).toBe(
			await Promise.race([expectFunction(plain)(), Promise.resolve('other')]),
		);
	});

	test('rejected await restores into customer catch and finally', async () => {
		startRuntime();
		const source = `
async function run() {
  const order = [];
  try {
    await Promise.reject(new Error('nope'));
    order.push('then');
  } catch (error) {
    order.push('catch', error.message);
  } finally {
    order.push('finally');
  }
  return order;
}
`;
		const { plain, instrumented } = loadPlainAndInstrumented(source, 'diff-reject.js', 'run');
		expect(await expectFunction(instrumented)()).toEqual(await expectFunction(plain)());
		expect(await expectFunction(instrumented)()).toEqual(['catch', 'nope', 'finally']);
	});
});
