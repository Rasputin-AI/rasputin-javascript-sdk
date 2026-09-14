import { describe, expect, test } from 'bun:test';
import {
	browserInstrumentationIsSafe,
	instrumentBrowserSource,
} from '@rasputin-ai/instrumentation';

describe('final browser source verification', () => {
	test('accepts instrumented functions, observe wraps, and assignment patterns', () => {
		const source = `
function assign(obj, out) {
  ({ x: out.b } = obj);
  const n = obj.n;
  return n;
}
`;
		const instrumented = instrumentBrowserSource(source, 'verify-ok.js');
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(browserInstrumentationIsSafe('verify-ok.js', source, instrumented.code)).toBe(true);
		expect(instrumented.code).toContain('({ x: out.b } = obj)');
		expect(instrumented.code).toContain('__rasputinO');
	});

	test('keeps if (cond) return as a single return statement', () => {
		const source = `
import * as $ from 'svelte/internal/client';
const total = $.derived(() => {
  if (!ready) return;
  return cart.total;
});
`;
		const instrumented = instrumentBrowserSource(source, 'bare-return.svelte');
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(instrumented.code).toMatch(/if\s*\(!ready\)\s*return void __rasputinL\(\d+\);/);
		expect(instrumented.code).not.toMatch(/if\s*\(!ready\)\s*__rasputinL\(\d+\);\s*return;/);
	});

	test('accepts compiler-known object literals', () => {
		const source = `
export const defaultCreateRecipientPayload = (name, type, walletAddress, country) => ({
  name,
  type,
  wallet_address: walletAddress,
  country,
});
`;
		const instrumented = instrumentBrowserSource(source, 'payload.ts');
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(instrumented.code).toContain('__rasputinK');
		expect(browserInstrumentationIsSafe('payload.ts', source, instrumented.code)).toBe(true);
	});

	test('does not refuse a file because a literal contains a function', () => {
		const source = `
export const checkout = async (cartId) => {
  const raced = await Promise.race([
    fetch('/api/checkout', { method: 'POST', body: cartId }),
    new Promise((resolve) => {
      setTimeout(() => resolve(new Response('{}')), 2000);
    }),
  ]);
  return raced;
};
export const createGetterObject = () => {
  let reads = 0;
  return { object: { get danger() { reads += 1; return 1; } }, reads: () => reads };
};
`;
		const instrumented = instrumentBrowserSource(source, 'flow-like.ts');
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(instrumented.delta?.functions.some((fn) => fn.name === 'checkout')).toBe(true);
		expect(instrumented.code).toContain('new Promise((resolve)');
	});

	test('rejects invalid JS and structural rewrites', () => {
		expect(
			browserInstrumentationIsSafe('bad.js', 'function f(){ return 1 }', 'function f(){ return 1'),
		).toBe(false);
		expect(
			browserInstrumentationIsSafe(
				'bad.js',
				'function f(){ return 1 }',
				'function f(){ if (false) return 1 }',
			),
		).toBe(false);
	});
});
