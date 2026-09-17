import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import {
	expectFunction,
	loadPlainAndBrowserInstrumented,
	probePath,
	startRuntime,
} from './helpers.ts';

describe('method this-read', () => {
	test('does not emit this?.methodName for instrumentation metadata', () => {
		const instrumented = instrumentBrowserSource(
			`
const host = {
  explode() { throw new Error('boom') }
};
`,
			probePath('method-this-read.js'),
		);
		expect(instrumented.code).not.toContain('this?.explode');
		expect(instrumented.code).not.toMatch(/this\?\.explode/);
	});

	test('proxy get trap count matches plain method dispatch', () => {
		startRuntime();
		const source = `
function makeHost(onGet) {
  const impl = {
    explode() { return this.n },
    n: 3,
  };
  return new Proxy(impl, {
    get(target, key, receiver) {
      if (key === 'explode') onGet();
      return Reflect.get(target, key, receiver);
    },
  });
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'method-proxy.js',
			'makeHost',
		);
		const makePlain = expectFunction(plain);
		const makeInstrumented = expectFunction(instrumented);
		let plainGets = 0;
		let instrumentedGets = 0;
		const plainHost = makePlain(() => {
			plainGets += 1;
		});
		const instrumentedHost = makeInstrumented(() => {
			instrumentedGets += 1;
		});
		if (!plainHost || typeof plainHost !== 'object') throw new Error('expected host');
		if (!instrumentedHost || typeof instrumentedHost !== 'object') throw new Error('expected host');
		const plainMethod = Reflect.get(plainHost, 'explode');
		const instrumentedMethod = Reflect.get(instrumentedHost, 'explode');
		expect(expectFunction(plainMethod).call(plainHost)).toBe(3);
		expect(expectFunction(instrumentedMethod).call(instrumentedHost)).toBe(3);
		expect(instrumentedGets).toBe(plainGets);
	});

	test('getter-backed method, throwing getter, and side-effect getter stay parity', () => {
		startRuntime();
		const source = `
function getterHost(onGet) {
  return {
    get explode() {
      onGet('get');
      return function explode() {
        onGet('body');
        return this;
      };
    },
  };
}
function throwingGetterHost(onGet) {
  return {
    get explode() {
      onGet();
      throw new Error('blocked');
    },
  };
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'method-getter.js',
			'{ getterHost, throwingGetterHost }',
		);
		const readApi = (value: unknown) => {
			if (!value || typeof value !== 'object') throw new Error('expected api');
			if (!('getterHost' in value) || !('throwingGetterHost' in value)) {
				throw new Error('expected getter hosts');
			}
			return {
				getterHost: expectFunction(value.getterHost),
				throwingGetterHost: expectFunction(value.throwingGetterHost),
			};
		};
		const plainApi = readApi(plain);
		const instrumentedApi = readApi(instrumented);

		const plainOrder: string[] = [];
		const instrumentedOrder: string[] = [];
		const plainHost = plainApi.getterHost((step: unknown) => {
			if (typeof step === 'string') plainOrder.push(step);
		});
		const instrumentedHost = instrumentedApi.getterHost((step: unknown) => {
			if (typeof step === 'string') instrumentedOrder.push(step);
		});
		if (!plainHost || typeof plainHost !== 'object') throw new Error('expected host');
		if (!instrumentedHost || typeof instrumentedHost !== 'object') throw new Error('expected host');
		const plainResult = expectFunction(Reflect.get(plainHost, 'explode')).call(plainHost);
		const instrumentedResult = expectFunction(Reflect.get(instrumentedHost, 'explode')).call(
			instrumentedHost,
		);
		expect(instrumentedResult).toBe(instrumentedHost);
		expect(plainResult).toBe(plainHost);
		expect(instrumentedOrder).toEqual(plainOrder);

		let plainThrows = 0;
		let instrumentedThrows = 0;
		const plainThrowing = plainApi.throwingGetterHost(() => {
			plainThrows += 1;
		});
		const instrumentedThrowing = instrumentedApi.throwingGetterHost(() => {
			instrumentedThrows += 1;
		});
		if (!plainThrowing || typeof plainThrowing !== 'object') throw new Error('expected host');
		if (!instrumentedThrowing || typeof instrumentedThrowing !== 'object') {
			throw new Error('expected host');
		}
		let plainError: unknown;
		let instrumentedError: unknown;
		try {
			Reflect.get(plainThrowing, 'explode');
		} catch (error) {
			plainError = error;
		}
		try {
			Reflect.get(instrumentedThrowing, 'explode');
		} catch (error) {
			instrumentedError = error;
		}
		if (!(plainError instanceof Error) || !(instrumentedError instanceof Error)) {
			throw new Error('expected getter errors');
		}
		expect(instrumentedError.message).toBe(plainError.message);
		expect(instrumentedThrows).toBe(plainThrows);
		expect(instrumentedThrows).toBe(1);
	});

	test('second get of a method name is not introduced by instrumentation', () => {
		startRuntime();
		const source = `
function makeHostile() {
  const impl = {
    explode() { return 'ok' },
  };
  let reads = 0;
  return new Proxy(impl, {
    get(target, key, receiver) {
      if (key === 'explode') {
        reads += 1;
        if (reads > 1) throw new Error('second get');
      }
      return Reflect.get(target, key, receiver);
    },
  });
}
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'method-second-get.js',
			'makeHostile',
		);
		const plainHost = expectFunction(plain)();
		const instrumentedHost = expectFunction(instrumented)();
		if (!plainHost || typeof plainHost !== 'object') throw new Error('expected host');
		if (!instrumentedHost || typeof instrumentedHost !== 'object') throw new Error('expected host');
		expect(expectFunction(Reflect.get(plainHost, 'explode')).call(plainHost)).toBe('ok');
		expect(expectFunction(Reflect.get(instrumentedHost, 'explode')).call(instrumentedHost)).toBe(
			'ok',
		);
	});
});
