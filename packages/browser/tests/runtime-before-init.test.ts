import { afterEach, describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import {
	getBrowserRuntimeState,
	RasputinBrowserInit,
	resetBrowserRuntime,
} from '../src/browser-runtime.ts';
import { expectFunction, probePath } from './helpers.ts';

const RUNTIME = Symbol.for('rasputin.execution.runtime.v3');

const uninstallRuntime = () => {
	resetBrowserRuntime();
	Reflect.deleteProperty(globalThis, RUNTIME);
	Reflect.deleteProperty(globalThis, '__rasputinO');
	Reflect.deleteProperty(globalThis, '__rasputinK');
	Reflect.deleteProperty(globalThis, '__rasputinR');
	Reflect.deleteProperty(globalThis, '__rasputinL');
	Reflect.deleteProperty(globalThis, '__rasputinT');
	Reflect.deleteProperty(globalThis, '__rasputinD');
	Reflect.deleteProperty(globalThis, '__rasputinReg');
	Reflect.deleteProperty(globalThis, '__rasputinRuntime');
};

const loadWithoutInit = (source: string, fileName: string, expression: string): unknown => {
	const instrumented = instrumentBrowserSource(source, probePath(fileName));
	expect(instrumented.verificationFailed).toBeUndefined();
	return new Function(`${instrumented.code}; return (${expression});`)();
};

describe('instrumented modules before runtime init', () => {
	afterEach(uninstallRuntime);

	test('module evaluation before init is a passthrough', () => {
		uninstallRuntime();
		const checkout = expectFunction(
			loadWithoutInit(`function checkout(id) { return id }`, 'init-before.js', 'checkout'),
		);
		expect(checkout('ok')).toBe('ok');
		expect(getBrowserRuntimeState().stats.functionCallsObserved).toBe(0);
	});

	test('a later lazy chunk is also inert until init', () => {
		uninstallRuntime();
		const first = expectFunction(
			loadWithoutInit(`function first(id) { return id }`, 'init-lazy-a.js', 'first'),
		);
		const second = expectFunction(
			loadWithoutInit(`function second(id) { return id + '-lazy' }`, 'init-lazy-b.js', 'second'),
		);
		expect(first(1)).toBe(1);
		expect(second(1)).toBe('1-lazy');
	});

	test('a worker-like isolated realm does not throw without a registry', () => {
		uninstallRuntime();
		const source = instrumentBrowserSource(
			`function work(n) { return n * 2 }`,
			probePath('init-worker.js'),
		).code;
		const isolated = {
			Symbol,
			globalThis: undefined as unknown,
		};
		isolated.globalThis = isolated;
		const work = new Function('globalThis', 'Symbol', `${source}; return work;`)(isolated, Symbol);
		expect(expectFunction(work)(4)).toBe(8);
	});

	test('runtime absent entirely still executes application code', () => {
		uninstallRuntime();
		const explode = expectFunction(
			loadWithoutInit(
				`function explode(flag) { if (flag) throw new Error('app'); return 1 }`,
				'init-absent.js',
				'explode',
			),
		);
		expect(explode(false)).toBe(1);
		expect(() => explode(true)).toThrow('app');
	});

	test('installing the runtime afterward starts recording new calls', () => {
		uninstallRuntime();
		const checkout = expectFunction(
			loadWithoutInit(`function checkout(id) { return id }`, 'init-after.js', 'checkout'),
		);
		expect(checkout('plain')).toBe('plain');
		RasputinBrowserInit({ settlingMs: 20, holdMs: 2_000 });
		expect(checkout('recorded')).toBe('recorded');
		expect(getBrowserRuntimeState().stats.functionCallsObserved).toBeGreaterThan(0);
	});

	test('an incompatible registry is left in place and does not throw', () => {
		uninstallRuntime();
		const foreign = { register: 1, protocol: 'nope' };
		Reflect.set(globalThis, RUNTIME, foreign);
		const checkout = expectFunction(
			loadWithoutInit(`function checkout(id) { return id }`, 'init-bad-reg.js', 'checkout'),
		);
		expect(checkout(9)).toBe(9);
		expect(Reflect.get(globalThis, RUNTIME)).toBe(foreign);
	});
});
