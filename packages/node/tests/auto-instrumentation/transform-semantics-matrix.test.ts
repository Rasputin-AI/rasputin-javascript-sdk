import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/index';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const transform = (source: string, fileName: string) => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/auto-instrumentation/fixtures', fileName),
	});
	if (!transformed) throw new Error(`transform failed for ${fileName}`);
	return transformed.code;
};

const loadBoth = <T>(
	source: string,
	fileName: string,
	exports: string,
): { plain: T; instrumented: T } => ({
	plain: new Function(`${source}; return ${exports};`)() as T,
	instrumented: new Function(`${transform(source, fileName)}; return ${exports};`)() as T,
});

const invoke = (fn: () => unknown) => {
	try {
		return { kind: 'value' as const, value: fn() };
	} catch (error) {
		return { kind: 'throw' as const, error };
	}
};

describe('transformer semantic matrix', () => {
	test('destructured arrow + body var redeclaration stays loadable', () => {
		const source = 'const read = ({ a }) => { var a; return a; };';
		const { plain, instrumented } = loadBoth<(value: { a: number }) => unknown>(
			source,
			'matrix-arrow-var.js',
			'read',
		);
		expect(instrumented.length).toBe(plain.length);
		expect(instrumented({ a: 1 })).toBe(plain({ a: 1 }));
	});

	test('preserves .length for functions, arrows, and rest/defaults', () => {
		const source = `
function fn(a, b) { return a + b; }
const arrow = (x, y = 1) => x + y;
const rest = (a, ...rest) => rest.length;
const destructured = ({ a }, b) => a + b;
`;
		const { plain, instrumented } = loadBoth<{
			fn: { length: number };
			arrow: { length: number };
			rest: { length: number };
			destructured: { length: number };
		}>(source, 'matrix-length.js', '{ fn, arrow, rest, destructured }');
		expect(instrumented.fn.length).toBe(plain.fn.length);
		expect(instrumented.arrow.length).toBe(plain.arrow.length);
		expect(instrumented.rest.length).toBe(plain.rest.length);
		expect(instrumented.destructured.length).toBe(plain.destructured.length);
	});

	test('default parameters evaluate in the same scope and order', () => {
		const source = `
let order = [];
const a = () => { order.push('a'); return 1; };
const b = (left = a()) => { order.push('b'); return left; };
const c = (left = a(), right = b()) => left + right;
`;
		const run = (code: string) =>
			new Function(
				`${code}; const first = c(); const second = c(4); return { first, second, order: order.slice() };`,
			)() as { first: number; second: number; order: string[] };
		expect(run(transform(source, 'matrix-defaults.js'))).toEqual(run(source));
	});

	test('return in finally keeps var/parameter semantics', () => {
		const source = `
function legacyOpts(opts) {
  try {
    var opts = opts || { fallback: true };
    return opts;
  } finally {
    return opts;
  }
}
`;
		const { plain, instrumented } = loadBoth<(opts?: { a?: number }) => unknown>(
			source,
			'matrix-finally-return.js',
			'legacyOpts',
		);
		expect(instrumented({ a: 1 })).toEqual(plain({ a: 1 }));
		expect(instrumented()).toEqual(plain());
	});

	test('throw in finally is recorded as a throw, not an exit', () => {
		const source = `
function fail() {
  try {
    return 1;
  } finally {
    throw new Error('finally-wins');
  }
}
`;
		const fail = new Function(
			`${transform(source, 'matrix-finally-throw.js')}; return fail;`,
		)() as () => never;
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () => fail());
		} catch (error) {
			thrown = error;
		}
		uninstall();
		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toBe('finally-wins');
		const events = errorState(execution, thrown)?.events ?? [];
		expect(events.some((event) => event.type === 'function_throw')).toBe(true);
		expect(events.some((event) => event.type === 'function_exit')).toBe(false);
	});

	test('does not rewrite returns inside nested generators or constructors', () => {
		const source = `
function outer() {
  function* gen() {
    return 7;
  }
  class Box {
    constructor(value) {
      this.value = value;
      return this;
    }
  }
  return { fromGen: gen().next().value, fromCtor: new Box(3).value };
}
`;
		const { plain, instrumented } = loadBoth<() => { fromGen: number; fromCtor: number }>(
			source,
			'matrix-nested-fn.js',
			'outer',
		);
		expect(instrumented()).toEqual(plain());
	});

	test('preserves this, arguments, new.target, super, and strict mode', () => {
		const source = `
'use strict';
const service = {
  label: 'svc',
  read() { return this.label; },
};
function collect() { return { length: arguments.length, first: arguments[0] }; }
function Box(value) {
  if (new.target !== Box) throw new Error('not-constructed');
  this.value = value;
}
class Base { tag() { return 'base'; } }
class Child extends Base { tag() { return super.tag() + '-child'; } }
`;
		const { plain, instrumented } = loadBoth<{
			service: { read: () => string };
			collect: (first: string) => { length: number; first: string };
			Box: new (value: number) => { value: number };
			Child: new () => { tag: () => string };
		}>(source, 'matrix-js-semantics.js', '{ service, collect, Box, Child }');
		expect(instrumented.service.read()).toBe(plain.service.read());
		expect(instrumented.collect('a')).toEqual(plain.collect('a'));
		expect(new instrumented.Box(4).value).toBe(new plain.Box(4).value);
		expect(new instrumented.Child().tag()).toBe(new plain.Child().tag());
		expect(invoke(() => (instrumented.Box as unknown as (value: number) => void)(1)).kind).toBe(
			invoke(() => (plain.Box as unknown as (value: number) => void)(1)).kind,
		);
	});

	test('return without a semicolon stays a single return', () => {
		const source = 'function last(a, b) { return a, b\n}';
		const { plain, instrumented } = loadBoth<(a: number, b: number) => number>(
			source,
			'matrix-asi-return.js',
			'last',
		);
		expect(instrumented(1, 2)).toBe(plain(1, 2));
		expect(instrumented(1, 2)).toBe(2);
	});

	test('bare return followed by ASI continuation tokens stays a return', () => {
		const cases: Array<{ fileName: string; source: string; run: string }> = [
			{
				fileName: 'asi-return-paren.js',
				source:
					'let n=0;function f(x){if(!x)return\n(x.n,n++)};function q(){f(null);f({n:1});return n}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-bracket.js',
				source:
					'let n=0;function f(x){if(!x)return\n[1].forEach(()=>n++)};function q(){f(0);f(1);return n}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-template.js',
				source: 'function f(){if(1)return\n`t`};function q(){return f()}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-plus.js',
				source: 'function f(x){if(1)return\n+x};function q(){return f(3)}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-minus.js',
				source: 'function f(x){if(1)return\n-x};function q(){return f(3)}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-slash.js',
				source: 'function f(x){if(1)return\n/x/.test(x)};function q(){return f("x")}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-bang.js',
				source: 'function f(x){if(1)return\n!x};function q(){return f(0)}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-ident.js',
				source: 'let n=0;function f(){if(1)return\nn++};function q(){return {v:f(),n}}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-member.js',
				source: 'const o={n:1};function f(){if(1)return\no.n};function q(){return f()}',
				run: 'q()',
			},
			{
				fileName: 'asi-return-unbraced.js',
				source: 'function f(x){if(!x)return\nelse return 2};function q(){return {a:f(0),b:f(1)}}',
				run: 'q()',
			},
		];
		for (const item of cases) {
			const transformed = transform(item.source, item.fileName);
			expect(transformed, item.fileName).not.toMatch(/return \S+\.leave\(\)\s*\n\s*[([]/);
			const plain = new Function(`${item.source}; return ${item.run};`)();
			const instrumented = new Function(`${transformed}; return ${item.run};`)();
			expect(instrumented, item.fileName).toEqual(plain);
		}
	});

	test('bare-return ASI matrix matches on Node and Bun', () => {
		const cases: Array<{ name: string; source: string; run: string }> = [
			{
				name: 'paren',
				source:
					'let n=0;function f(x){if(!x)return\n(x.n,n++)};function q(){f(null);f({n:1});return n}',
				run: 'q()',
			},
			{
				name: 'bracket',
				source:
					'let n=0;function f(x){if(!x)return\n[1].forEach(()=>n++)};function q(){f(0);f(1);return n}',
				run: 'q()',
			},
			{
				name: 'template',
				source: 'function f(){if(1)return\n`t`};function q(){return f()}',
				run: 'q()',
			},
			{
				name: 'plus',
				source: 'function f(x){if(1)return\n+x};function q(){return f(3)}',
				run: 'q()',
			},
			{
				name: 'minus',
				source: 'function f(x){if(1)return\n-x};function q(){return f(3)}',
				run: 'q()',
			},
			{
				name: 'slash',
				source: 'function f(x){if(1)return\n/x/.test(x)};function q(){return f("x")}',
				run: 'q()',
			},
			{
				name: 'bang',
				source: 'function f(x){if(1)return\n!x};function q(){return f(0)}',
				run: 'q()',
			},
			{
				name: 'ident',
				source: 'let n=0;function f(){if(1)return\nn++};function q(){return {v:f(),n}}',
				run: 'q()',
			},
			{
				name: 'member',
				source: 'const o={n:1};function f(){if(1)return\no.n};function q(){return f()}',
				run: 'q()',
			},
			{
				name: 'unbraced-if',
				source: 'function f(x){if(!x)return\nelse return 2};function q(){return {a:f(0),b:f(1)}}',
				run: 'q()',
			},
		];
		const evaluate = (runtime: string, code: string, run: string) => {
			const result = spawnSync(
				runtime,
				[
					'-e',
					`${code};const out=(()=>{try{return{ok:true,v:${run}}}catch(e){return{ok:false,name:e&&e.constructor?e.constructor.name:String(e)}}})();process.stdout.write('RASPUTIN_ASI'+JSON.stringify(out));`,
				],
				{ encoding: 'utf8' },
			);
			if (result.status !== 0) {
				throw new Error(`${runtime} ASI eval failed: ${result.stderr || result.stdout}`);
			}
			const marker = result.stdout.indexOf('RASPUTIN_ASI');
			if (marker < 0) {
				throw new Error(
					`${runtime} ASI eval produced no result: ${result.stderr || result.stdout}`,
				);
			}
			return JSON.parse(result.stdout.slice(marker + 'RASPUTIN_ASI'.length)) as {
				ok: boolean;
				v?: unknown;
				name?: string;
			};
		};
		for (const item of cases) {
			const transformed = transform(item.source, `asi-runtime-${item.name}.js`);
			for (const runtime of [process.execPath, 'node']) {
				const plain = evaluate(runtime, item.source, item.run);
				const instrumented = evaluate(runtime, transformed, item.run);
				expect(instrumented, `${runtime} ${item.name}`).toEqual(plain);
			}
		}
	});

	test('sequence-expression returns keep the last value', () => {
		const source = `
function seq() { return 1, 2; }
function seqSide() {
  const out = [];
  const log = (x) => { out.push(x); return x; };
  return log('a'), log('b'), out;
}
const obj = { get v() { return 1, 2; } };
const arrow = () => { return 1, 2; };
async function asyncSeq() { await 0; return 1, 6 + 1; }
`;
		const { plain, instrumented } = loadBoth<{
			seq: () => number;
			seqSide: () => string[];
			obj: { v: number };
			arrow: () => number;
			asyncSeq: () => Promise<number>;
		}>(source, 'matrix-sequence-return.js', '{ seq, seqSide, obj, arrow, asyncSeq }');
		expect(instrumented.seq()).toBe(plain.seq());
		expect(instrumented.seqSide()).toEqual(plain.seqSide());
		expect(instrumented.obj.v).toBe(plain.obj.v);
		expect(instrumented.arrow()).toBe(plain.arrow());
		return Promise.all([instrumented.asyncSeq(), plain.asyncSeq()]).then(([left, right]) => {
			expect(left).toBe(right);
		});
	});

	test('unbraced and labeled for-await keep control flow', async () => {
		const source = `
async function ifSkip(flag, items) {
  let n = 0;
  if (flag) for await (const x of items) n += x;
  return n;
}
async function elseOnly(flag, items) {
  let n = 0;
  if (flag) n = -1;
  else for await (const x of items) n += x;
  return n;
}
async function whileNest(items) {
  let n = 0;
  let i = 2;
  while (i-- > 0) for await (const x of items) n += x;
  return n;
}
async function labeledContinue(items) {
  let n = 0;
  outer: for await (const x of items) {
    if (x === 2) continue outer;
    n += x;
  }
  return n;
}
async function labeledBreak(items) {
  let n = 0;
  outer: for await (const x of items) {
    if (x === 2) break outer;
    n += x;
  }
  return n;
}
async function forNest(items) {
  let n = 0;
  for (let i = 0; i < 1; i++) for await (const x of items) n += x;
  return n;
}
async function nestedLabels(items) {
  let n = 0;
  outer: for await (const x of items) {
    inner: for await (const y of items) {
      if (y === 2) continue outer;
      if (x === 3) break inner;
      n += y;
    }
  }
  return n;
}
`;
		const { plain, instrumented } = loadBoth<{
			ifSkip: (flag: boolean, items: number[]) => Promise<number>;
			elseOnly: (flag: boolean, items: number[]) => Promise<number>;
			whileNest: (items: number[]) => Promise<number>;
			labeledContinue: (items: number[]) => Promise<number>;
			labeledBreak: (items: number[]) => Promise<number>;
			forNest: (items: number[]) => Promise<number>;
			nestedLabels: (items: number[]) => Promise<number>;
		}>(
			source,
			'matrix-for-await.js',
			'{ ifSkip, elseOnly, whileNest, labeledContinue, labeledBreak, forNest, nestedLabels }',
		);
		const items = [1, 2, 3];
		expect(await instrumented.ifSkip(false, items)).toBe(await plain.ifSkip(false, items));
		expect(await instrumented.elseOnly(true, items)).toBe(await plain.elseOnly(true, items));
		expect(await instrumented.whileNest([1, 2])).toBe(await plain.whileNest([1, 2]));
		expect(await instrumented.labeledContinue(items)).toBe(await plain.labeledContinue(items));
		expect(await instrumented.labeledBreak(items)).toBe(await plain.labeledBreak(items));
		expect(await instrumented.forNest(items)).toBe(await plain.forNest(items));
		expect(await instrumented.nestedLabels(items)).toBe(await plain.nestedLabels(items));
	});

	test('minified sequence-expression returns keep checkout math', async () => {
		const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
		const { tmpdir } = await import('node:os');
		const { join } = await import('node:path');
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-minify-'));
		writeFileSync(
			join(directory, 'pricing.ts'),
			`
export function applyDiscount(total: number, pct: number) {
  return total - total * pct;
}
export function checkout(items: number[], pct: number) {
  const total = items.reduce((a, b) => a + b, 0);
  return applyDiscount(total, pct);
}
export function seqReturn(left: number, right: number) {
  return left, right;
}
export function lateReturn(left: number, right: number) {
  left + 1;
  return right;
}
`,
		);
		try {
			const built = await Bun.build({
				entrypoints: [join(directory, 'pricing.ts')],
				minify: true,
				target: 'node',
				format: 'esm',
			});
			const minified = await built.outputs[0]?.text();
			if (!minified) throw new Error('minify produced no output');
			const transformed = transformSource(minified, {
				filePath: join(directory, 'pricing.js'),
			});
			if (!transformed) {
				const unverified = transformSource(minified, {
					filePath: join(directory, 'pricing.js'),
					verifyTransform: false,
				});
				throw new Error(
					`minified transform failed\nminified:\n${minified}\nunverified:\n${unverified?.code ?? '<none>'}`,
				);
			}
			const loadExports = (code: string) => {
				const clause = /export\s*\{([^}]+)\}/.exec(code)?.[1] ?? '';
				const aliases = clause
					.split(',')
					.map((part) => part.trim())
					.filter(Boolean)
					.map((part) => {
						const [local, name] = part.split(/\s+as\s+/).map((piece) => piece.trim());
						return `${name ?? local}:${local}`;
					});
				const script = code.replace(/\bexport\s*\{[^}]*\}/g, '').replace(/\bexport\s+/g, '');
				return new Function(`${script}; return { ${aliases.join(',')} };`)() as {
					checkout: (items: number[], pct: number) => number;
					seqReturn: (left: number, right: number) => number;
					lateReturn: (left: number, right: number) => number;
				};
			};
			const plain = loadExports(minified);
			const instrumented = loadExports(transformed.code);
			expect(instrumented.checkout([10, 20], 0.5)).toBe(plain.checkout([10, 20], 0.5));
			expect(instrumented.seqReturn(1, 2)).toBe(plain.seqReturn(1, 2));
			expect(instrumented.lateReturn(1, 2)).toBe(plain.lateReturn(1, 2));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test('curried expression arrows keep argument bindings when the inner body throws', () => {
		const source = 'const parse = (a) => (b) => JSON.parse(b);';
		const { plain, instrumented } = loadBoth<(outer: string) => (inner: string) => unknown>(
			source,
			'matrix-curried-arrow.js',
			'parse',
		);
		const plainThrown = invoke(() => plain('OUTER')('{'));
		const instrumentedThrown = invoke(() => instrumented('OUTER')('{'));
		expect(instrumentedThrown.kind).toBe(plainThrown.kind);
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () => instrumented('OUTER')('{'));
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const enters = (errorState(execution, thrown)?.events ?? []).filter(
			(event) => event.type === 'function_enter',
		);
		const inner = enters.at(-1);
		expect(inner?.type === 'function_enter' ? inner.args : undefined).toEqual(['{']);
	});

	test('compact keyword-adjacent returns and awaits stay executable', async () => {
		const syncCases: Array<{ fileName: string; source: string; run: string }> = [
			{
				fileName: 'compact-return-object.js',
				source: 'function q(){if(!1)return{ok:!1};return{ok:!0}}',
				run: 'q()',
			},
			{ fileName: 'compact-return-paren.js', source: 'function q(){return(1+2)}', run: 'q()' },
			{ fileName: 'compact-return-bracket.js', source: 'function q(){return[1,2]}', run: 'q()' },
			{ fileName: 'compact-return-template.js', source: 'function q(){return`t`}', run: 'q()' },
			{ fileName: 'compact-return-bang.js', source: 'function q(){return!0}', run: 'q()' },
			{ fileName: 'compact-return-minus.js', source: 'function q(){return-1}', run: 'q()' },
			{
				fileName: 'compact-return-typeof.js',
				source: 'function q(x){return typeof x}',
				run: 'q(1)',
			},
			{
				fileName: 'compact-return-ternary.js',
				source: 'function q(x){return x?1:2}',
				run: 'q(true)',
			},
		];
		for (const item of syncCases) {
			const transformed = transform(item.source, item.fileName);
			expect(transformed).not.toMatch(/\b(?:return|await)__rasputin/);
			const plain = new Function(`${item.source}; return ${item.run};`)();
			const instrumented = new Function(`${transformed}; return ${item.run};`)();
			expect(instrumented, item.fileName).toEqual(plain);
		}
		const asyncCases: Array<{ fileName: string; source: string; run: string }> = [
			{
				fileName: 'compact-await-paren.js',
				source: 'async function q(a,b){return await(a,b)}',
				run: 'q(1,2)',
			},
			{
				fileName: 'compact-await-or.js',
				source: 'async function q(a,b){return await(a||b)}',
				run: 'q(0,3)',
			},
		];
		for (const item of asyncCases) {
			const transformed = transform(item.source, item.fileName);
			expect(transformed).not.toMatch(/\b(?:return|await)__rasputin/);
			const plain = await new Function(`${item.source}; return ${item.run};`)();
			const instrumented = await new Function(`${transformed}; return ${item.run};`)();
			expect(instrumented, item.fileName).toEqual(plain);
		}
	});

	test('empty bodies and first-statement await/for-await stay instrumented', async () => {
		const cases: Array<{ fileName: string; source: string }> = [
			{
				fileName: 'empty-arrow.js',
				source: 'const noop = () => {};\nfunction q(){ return noop(); }',
			},
			{
				fileName: 'empty-method.js',
				source: 'class A { m(){} }\nfunction q(){ return new A().m(); }',
			},
			{
				fileName: 'empty-constructor.js',
				source: 'class A { constructor(){} }\nfunction q(){ return new A(); }',
			},
			{ fileName: 'empty-promise.js', source: 'function q(){ return new Promise(() => {}); }' },
			{ fileName: 'empty-catch.js', source: 'function q(p){ return p.catch(() => {}); }' },
			{
				fileName: 'await-first.js',
				source:
					'async function f(p){await p;return "after"}\nasync function q(){ return f(Promise.resolve(1)); }',
			},
			{
				fileName: 'for-await-first.js',
				source:
					'async function* gen(){yield 1;yield 2}\nasync function consume(stream){for await (const x of stream){void x}}\nasync function q(){ await consume(gen()); return 1; }',
			},
			{
				fileName: 'return-first.js',
				source: 'function q(){return}',
			},
		];
		for (const item of cases) {
			expect(() => transform(item.source, item.fileName), item.fileName).not.toThrow();
			const code = transform(item.source, item.fileName);
			expect(code, item.fileName).toContain('__rasputinH__');
			expect(() => new Function(code.replace(/^export\s+/gm, '')), item.fileName).not.toThrow();
		}
		const awaitFirst = loadBoth<(p: Promise<number>) => Promise<string>>(
			'async function f(p){await p;return "after"}',
			'await-first-run.js',
			'f',
		);
		expect(await awaitFirst.instrumented(Promise.resolve(1))).toBe(
			await awaitFirst.plain(Promise.resolve(1)),
		);
	});

	test('esbuild and bun minify output stays executable after transform', async () => {
		const { transformSync } = await import('esbuild');
		const source = `
export function parseUser(input) {
  if (!input) return { ok: false, error: "empty" };
  const [first, last = ""] = String(input.name ?? "").split(" ");
  return { ok: true, user: { first, last, age: Number(input.age) || 0 } };
}
export async function pick(a, b) {
  return await (a || b);
}
`;
		const esbuildMinified = transformSync(source, {
			minify: true,
			format: 'esm',
			target: 'es2022',
		}).code;
		const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
		const { tmpdir } = await import('node:os');
		const { join } = await import('node:path');
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-minify-class-'));
		writeFileSync(join(directory, 'users.ts'), source);
		try {
			const built = await Bun.build({
				entrypoints: [join(directory, 'users.ts')],
				minify: true,
				target: 'node',
				format: 'esm',
			});
			const bunMinified = await built.outputs[0]?.text();
			if (!bunMinified) throw new Error('bun minify produced no output');
			for (const [label, minified] of [
				['esbuild', esbuildMinified],
				['bun', bunMinified],
			] as const) {
				const transformed = transformSource(minified, {
					filePath: join(directory, `${label}.js`),
				});
				if (!transformed) {
					throw new Error(`${label} minify transform refused\n${minified}`);
				}
				expect(transformed.code).not.toMatch(/\b(?:return|await)__rasputin/);
				const loadExports = (code: string) => {
					const clause = /export\s*\{([^}]+)\}/.exec(code)?.[1] ?? '';
					const aliases = clause
						.split(',')
						.map((part) => part.trim())
						.filter(Boolean)
						.map((part) => {
							const [local, name] = part.split(/\s+as\s+/).map((piece) => piece.trim());
							return `${name ?? local}:${local}`;
						});
					const script = code.replace(/\bexport\s*\{[^}]*\}/g, '').replace(/\bexport\s+/g, '');
					const returned = aliases.length > 0 ? aliases.join(',') : 'parseUser, pick';
					return new Function(`${script}; return { ${returned} };`)() as {
						parseUser: (input?: { name?: string; age?: string }) => unknown;
						pick: (a: unknown, b: unknown) => Promise<unknown>;
					};
				};
				const plain = loadExports(minified);
				const instrumented = loadExports(transformed.code);
				expect(instrumented.parseUser()).toEqual(plain.parseUser());
				expect(instrumented.parseUser({ name: 'Ada Lovelace', age: '36' })).toEqual(
					plain.parseUser({ name: 'Ada Lovelace', age: '36' }),
				);
				expect(await instrumented.pick(0, 3)).toEqual(await plain.pick(0, 3));
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test('nested try/catch/finally keeps the same thrown object', () => {
		const source = `
function work() {
  try {
    try {
      throw new Error('inner');
    } finally {
      void 0;
    }
  } catch (error) {
    throw error;
  }
}
`;
		const { plain, instrumented } = loadBoth<() => never>(source, 'matrix-nested-try.js', 'work');
		const plainThrown = invoke(plain);
		const instrumentedThrown = invoke(instrumented);
		expect(instrumentedThrown.kind).toBe(plainThrown.kind);
		if (instrumentedThrown.kind === 'throw' && plainThrown.kind === 'throw') {
			expect((instrumentedThrown.error as Error).message).toBe(
				(plainThrown.error as Error).message,
			);
		}
	});
});
