import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource, wrapExpressionSites } from '@rasputin-ai/instrumentation';
import { expectFunction } from '../helpers.ts';

const loadBoth = (source: string, fileName: string, expression: string) => {
	const instrumented = instrumentBrowserSource(source, fileName);
	expect(instrumented.verificationFailed, instrumented.code).toBeUndefined();
	new Function(instrumented.code);
	return {
		plain: new Function(`${source}; return (${expression});`)(),
		instrumented: new Function(`${instrumented.code}; return (${expression});`)(),
		code: instrumented.code,
	};
};

describe('final emit stays valid around assignment targets', () => {
	test('destructuring assignment targets are not wrapped as observe sites', () => {
		const source = `
function assign(obj, out, list, computed) {
  ({ x: out.b } = obj);
  for ({ x: out.b } of list) {}
  ({ [computed()]: out.b } = obj);
  const { email } = obj;
  ({ x: { y: out.c } } = obj);
  const literal = { x: obj.n };
  const optional = obj?.inner?.n ?? 0;
  const nullish = obj.missing ?? 7;
  obj.method?.();
  const rhs = (out.d = obj.n);
  const short = obj.flag && obj.n;
  return { b: out.b, c: out.c, email, literal, optional, nullish, rhs, short };
}
`;
		const wrapped = wrapExpressionSites(source, 'assign-targets.js');
		expect(wrapped.code).toContain('({ x: out.b } = obj)');
		expect(wrapped.code).toContain('for ({ x: out.b } of list)');
		expect(wrapped.code).toContain('({ [computed()]: out.b } = obj)');
		expect(wrapped.code).toContain('({ x: { y: out.c } } = obj)');
		const { plain, instrumented, code } = loadBoth(source, 'assign-targets.js', 'assign');
		expect(code).toContain('({ x: out.b } = obj)');
		expect(code).toContain('for ({ x: out.b } of list)');
		expect(code).toContain('({ [computed()]: out.b } = obj)');
		expect(code).toContain('({ x: { y: out.c } } = obj)');
		expect(code).not.toMatch(/__rasputinO\(\d+,out\.b\) =/);
		const obj = {
			x: { y: 3 },
			email: 'a@b.c',
			n: 4,
			inner: { n: 5 },
			missing: undefined,
			flag: true,
			method() {
				return 1;
			},
		};
		const outPlain = { b: 0, c: 0, d: 0 };
		const outInst = { b: 0, c: 0, d: 0 };
		const keys = ['k'];
		let computedPlain = 0;
		let computedInst = 0;
		expect(
			expectFunction(instrumented)(obj, outInst, [{ x: 9 }], () => {
				computedInst += 1;
				return keys[0];
			}),
		).toEqual(
			expectFunction(plain)(obj, outPlain, [{ x: 9 }], () => {
				computedPlain += 1;
				return keys[0];
			}),
		);
		expect(computedInst).toBe(computedPlain);
		expect(outInst).toEqual(outPlain);
	});

	test('verification failure ships the original customer source', () => {
		const source = `function checkout(id) { return id }\n`;
		const result = instrumentBrowserSource(source, 'ok-checkout.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).toContain('rasputin.instrumented.v3');
	});
});
