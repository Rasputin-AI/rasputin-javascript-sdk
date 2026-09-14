import { describe, expect, test } from 'bun:test';
import { loadPlainAndBrowserInstrumented, startRuntime } from './helpers.ts';

describe('Function#toString contract', () => {
	test('keeps kind, name, length, this, arguments, and new.target; source stays transformed', () => {
		startRuntime();
		const source = `
function checkout(a, b) { return a + b }
async function later(value) { return await value }
function Ctor(n) { this.n = n; this.target = new.target === Ctor }
const boxed = {
  n: 4,
  add(extra) { return this.n + extra },
};
`;
		const { plain, instrumented } = loadPlainAndBrowserInstrumented(
			source,
			'tostring-contract.js',
			'{ checkout, later, Ctor, boxed }',
		);
		const plainApi = plain as {
			checkout: (a: number, b: number) => number;
			later: (value: Promise<number>) => Promise<number>;
			Ctor: new (n: number) => { n: number; target: boolean };
			boxed: { n: number; add: (extra: number) => number };
		};
		const instrumentedApi = instrumented as typeof plainApi;
		expect(instrumentedApi.checkout.name).toBe(plainApi.checkout.name);
		expect(instrumentedApi.checkout.length).toBe(plainApi.checkout.length);
		expect(instrumentedApi.checkout.length).toBe(2);
		expect(instrumentedApi.later.constructor.name).toBe('AsyncFunction');
		expect(new instrumentedApi.Ctor(3)).toEqual({ n: 3, target: true });
		expect(instrumentedApi.boxed.add(2)).toBe(plainApi.boxed.add(2));
		expect(instrumentedApi.checkout(1, 2)).toBe(3);
		const instrumentedSource = Function.prototype.toString.call(instrumentedApi.checkout);
		const plainSource = Function.prototype.toString.call(plainApi.checkout);
		expect(instrumentedSource).toContain('__rasputin');
		expect(instrumentedSource).not.toBe(plainSource);
	});
});
