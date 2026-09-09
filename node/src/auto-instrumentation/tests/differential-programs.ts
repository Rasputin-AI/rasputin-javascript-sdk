import type { ExpectedCall } from './differential-oracle';

export type DifferentialProgram = {
	id: string;
	source: string;
	fileName: string;
	run: string;
	/** When false, only assert that transform succeeds (source is not a runnable script). */
	execute?: boolean;
	expectTrace?: ExpectedCall[];
	expectFoldedIfPresent?: string[];
	expectCulprit?: string;
};

const runtimeCanParse = (source: string): boolean => {
	try {
		new Function(source);
		return true;
	} catch {
		return false;
	}
};

export const runtimeSupportsAwaitUsing = runtimeCanParse(
	'async function f(){ await using x = { async [Symbol.asyncDispose](){} } }',
);

export const runtimeSupportsUsing = runtimeCanParse(
	'function f(){ using x = { [Symbol.dispose](){} } }',
);

/**
 * Deterministic programs covering historical transformer regressions and the
 * syntax Rasputin rewrites. Seeds are the `id` strings — do not renumber.
 */
export const DIFFERENTIAL_PROGRAMS: DifferentialProgram[] = [
	{
		id: 'hist-returned-concise-arrow',
		source: 'function f(){ return () => 1 }\nfunction run(){ return f()() }',
		fileName: 'diff-returned-arrow.js',
		run: 'run()',
	},
	{
		id: 'hist-curried-arrows',
		source: 'const add = (a) => (b) => a + b\nfunction run(){ return add(2)(4) }',
		fileName: 'diff-curried.js',
		run: 'run()',
	},
	{
		id: 'hist-curried-throw-args',
		source: `const make = (outer) => (inner) => {
  if (inner === 'boom') throw new Error('boom')
  return outer + inner
}
function run() {
  try { return { v: make('O')('boom') } }
  catch (error) { return { m: error.message } }
}`,
		fileName: 'diff-curried-throw.js',
		run: 'run()',
	},
	{
		id: 'hist-bare-return-else',
		source: 'function f(x){ if (x) return; else return 2 }\nfunction run(){ return [f(1), f(0)] }',
		fileName: 'diff-bare-else.js',
		run: 'run()',
	},
	{
		id: 'hist-bare-return-comment-else',
		source:
			'function f(x){ if (x) return; // c\n else return 2 }\nfunction run(){ return [f(1), f(0)] }',
		fileName: 'diff-bare-comment-else.js',
		run: 'run()',
	},
	{
		id: 'hist-do-return-while',
		source: 'function f(x){ do return; while (x) }\nfunction run(){ return f(1) }',
		fileName: 'diff-do-return.js',
		run: 'run()',
	},
	{
		id: 'hist-if-return-else-if',
		source:
			'function f(x){ if (x===1) return; else if (x===2) return 2; else return 3 }\nfunction run(){ return [f(1), f(2), f(3)] }',
		fileName: 'diff-else-if.js',
		run: 'run()',
	},
	{
		id: 'hist-named-reexport',
		source: `export { b as c } from './b.js'
export function f(){ return 1 }`,
		fileName: 'diff-reexport.mjs',
		run: 'f()',
		execute: false,
	},
	{
		id: 'hist-asi-return-paren',
		source:
			'let n=0;function f(x){if(!x)return\n(x.n,n++)};function run(){f(null);f({n:1});return n}',
		fileName: 'diff-asi-paren.js',
		run: 'run()',
	},
	{
		id: 'hist-sequence-return',
		source: 'function f(){ return (0, 2) }\nfunction run(){ return f() }',
		fileName: 'diff-seq.js',
		run: 'run()',
	},
	{
		id: 'sync-minified-return-bang',
		source: 'function f(x){return!x}function run(){return[f(0),f(1)]}',
		fileName: 'diff-min-bang.js',
		run: 'run()',
	},
	{
		id: 'sync-minified-return-object',
		source: 'function f(){return{a:1}}function run(){return f()}',
		fileName: 'diff-min-object.js',
		run: 'run()',
	},
	{
		id: 'sync-unbraced-if-else-return',
		source: 'function f(x){if(x)return 1;else return 2}function run(){return[f(1),f(0)]}',
		fileName: 'diff-unbraced-if.js',
		run: 'run()',
	},
	{
		id: 'sync-try-finally-return',
		source: 'function f(){try{return 1}finally{return 2}}function run(){return f()}',
		fileName: 'diff-finally-return.js',
		run: 'run()',
	},
	{
		id: 'sync-throw-in-finally',
		source:
			'function f(){try{return 1}finally{throw new Error("fin")}}function run(){try{f();return "ok"}catch(e){return e.message}}',
		fileName: 'diff-finally-throw.js',
		run: 'run()',
	},
	{
		id: 'sync-var-redeclare-param',
		source:
			'function f(opts){try{var opts=opts||{f:true};return opts}finally{return opts}}function run(){return[f({a:1}),f()]}',
		fileName: 'diff-var-redecl.js',
		run: 'run()',
	},
	{
		id: 'sync-destructure-arrow-var',
		source: 'const read=({a})=>{var a;return a};function run(){return read({a:1})}',
		fileName: 'diff-arrow-var.js',
		run: 'run()',
	},
	{
		id: 'sync-this-arguments-newtarget',
		source: `const service = { label: 'svc', read() { return this.label + arguments.length } }
function Ctor() { return new.target === Ctor }
function run() {
  return {
    method: service.read('x'),
    ctor: new Ctor(),
    notCtor: Ctor(),
  }
}`,
		fileName: 'diff-this-args.js',
		run: 'run()',
	},
	{
		id: 'sync-super-method',
		source: `const base = { tag() { return 'base' } }
const o = { __proto__: base, tag() { return 'o+' + super.tag() } }
function run(){ return o.tag() }`,
		fileName: 'diff-super.js',
		run: 'run()',
	},
	{
		id: 'sync-default-params',
		source: `let order=[]
const a=()=>{order.push('a');return 1}
const b=(left=a())=>{order.push('b');return left}
const c=(left=a(),right=b())=>left+right
function run(){const first=c();const second=c(4);return{first,second,order:order.slice()}}`,
		fileName: 'diff-defaults.js',
		run: 'run()',
	},
	{
		id: 'async-await-success',
		source: `async function later(value){ await Promise.resolve(); return value }
async function run(){ return await later(7) }`,
		fileName: 'diff-await-ok.js',
		run: 'run()',
	},
	{
		id: 'async-await-reject',
		source: `async function boom(){ await Promise.resolve(); throw new Error('nope') }
async function run(){ try { await boom(); return 'ok' } catch (e) { return e.message } }`,
		fileName: 'diff-await-rej.js',
		run: 'run()',
	},
	{
		id: 'async-for-await-unbraced',
		source: `async function consume(items){ let n=0; for await (const x of items) n += x; return n }
async function run(){ return await consume((async function*(){ yield 1; yield 2 })()) }`,
		fileName: 'diff-for-await.js',
		run: 'run()',
	},
	{
		id: 'async-for-await-label',
		source: `async function consume(items){
  let n=0
  outer: for await (const x of items) {
    if (x === 2) continue outer
    if (x === 4) break outer
    n += x
  }
  return n
}
async function run(){ return await consume((async function*(){ yield 1; yield 2; yield 3; yield 4; yield 5 })()) }`,
		fileName: 'diff-for-await-label.js',
		run: 'run()',
	},
	{
		id: 'async-try-catch-finally',
		source: `async function work(){
  let n=0
  try {
    await Promise.resolve()
    n += 1
    throw new Error('mid')
  } catch {
    n += 10
  } finally {
    n += 100
  }
  return n
}
async function run(){ return await work() }`,
		fileName: 'diff-async-tcf.js',
		run: 'run()',
	},
	{
		id: 'async-parentage-siblings',
		source: `async function child(tag){ await Promise.resolve(); return tag }
function sibling(tag){ return tag }
async function parent(){
  sibling('before')
  await child('c1')
  sibling('after')
  return [sibling('end'), await child('c2')]
}
async function run(){ return await parent() }`,
		fileName: 'diff-parentage.js',
		run: 'run()',
	},
	{
		id: 'async-concise-arrow',
		source:
			'const f = async (x) => await Promise.resolve(x + 1)\nasync function run(){ return await f(3) }',
		fileName: 'diff-async-arrow.js',
		run: 'run()',
	},
	{
		id: 'async-function-expression',
		source:
			'const f = async function (x) { return await Promise.resolve(x + 1) }\nasync function run(){ return await f(3) }',
		fileName: 'diff-async-fn-expr.js',
		run: 'run()',
	},
	{
		id: 'async-curried-arrow',
		source:
			'const f = (a) => async (b) => await Promise.resolve(a + b)\nasync function run(){ return await f(2)(5) }',
		fileName: 'diff-async-curried.js',
		run: 'run()',
	},
	{
		id: 'async-returned-arrow',
		source:
			'async function f(){ await Promise.resolve(); return async () => 11 }\nasync function run(){ return await (await f())() }',
		fileName: 'diff-async-returned-arrow.js',
		run: 'run()',
	},
	{
		id: 'async-method-this',
		source: `const service = {
  n: 4,
  async read(x){ await Promise.resolve(); return this.n + x }
}
async function run(){ return await service.read(1) }`,
		fileName: 'diff-async-this.js',
		run: 'run()',
	},
	{
		id: 'strict-arguments',
		source: `'use strict'
function collect(a){ return { a, len: arguments.length, first: arguments[0] } }
function run(){ return collect('z', 2) }`,
		fileName: 'diff-strict-args.js',
		run: 'run()',
	},
	{
		id: 'label-unbraced-for',
		source: `function f(){
  let n=0
  outer: for (const x of [1,2,3,4]) {
    if (x===2) continue outer
    if (x===4) break outer
    n += x
  }
  return n
}
function run(){ return f() }`,
		fileName: 'diff-labels.js',
		run: 'run()',
	},
	{
		id: 'rest-default-destructure',
		source: `function f({a}, b=2, ...rest){ return [a,b,rest.length] }
const g = (x, y=1) => x+y
function run(){ return { f: f({a:1}, undefined, 9, 8), g: g(3) } }`,
		fileName: 'diff-params.js',
		run: 'run()',
	},
	{
		id: 'empty-and-directive',
		source: `function empty(){}
function directed(){ 'use strict'; return 2 }
function run(){ return [empty(), directed()] }`,
		fileName: 'diff-empty.js',
		run: 'run()',
	},
	{
		id: 'minified-async-arrow',
		source: 'const f=async x=>await x;async function run(){return await f(Promise.resolve(9))}',
		fileName: 'diff-min-async.js',
		run: 'run()',
	},
	{
		id: 'stack-run-throw-before-await',
		source: "async function run(){ throw new Error('sync-throw') }",
		fileName: 'diff-stack-run-sync.js',
		run: 'run()',
		expectFoldedIfPresent: ['run'],
		expectCulprit: 'run',
	},
	{
		id: 'stack-inner-from-run',
		source: `async function inner(){ await Promise.resolve(); throw new Error('from-inner') }
async function run(){ await Promise.resolve(); return await inner() }`,
		fileName: 'diff-stack-inner-run.js',
		run: 'run()',
		expectFoldedIfPresent: ['inner', 'run'],
		expectCulprit: 'inner',
	},
	{
		id: 'stack-run-throw-after-await',
		source: "async function run(){ await Promise.resolve(); throw new Error('after-await') }",
		fileName: 'diff-stack-run-await.js',
		run: 'run()',
		expectFoldedIfPresent: ['run'],
		expectCulprit: 'run',
	},
	{
		id: 'stack-object-run',
		source: `const service = { async run(){ throw new Error('object-run') } }
function start(){ return service.run() }`,
		fileName: 'diff-stack-object-run.js',
		run: 'start()',
		expectFoldedIfPresent: ['run'],
		expectCulprit: 'run',
	},
	{
		id: 'async-await-using',
		source: `async function work(){
  const order=[]
  async function dispose(){ order.push('dispose') }
  {
    await using x = { [Symbol.asyncDispose]: dispose }
    order.push('body')
  }
  return order.slice()
}
async function run(){ return await work() }`,
		fileName: 'diff-await-using.js',
		run: 'run()',
		execute: runtimeSupportsAwaitUsing,
	},
	{
		id: 'async-await-using-dispose-throw',
		source: `async function boom(){ throw new Error('dispose') }
async function work(){
  await using x = { [Symbol.asyncDispose]: boom }
  return 1
}
async function run(){ try { return await work() } catch (e) { return e.message } }`,
		fileName: 'diff-await-using-throw.js',
		run: 'run()',
		execute: runtimeSupportsAwaitUsing,
	},
	{
		id: 'sync-using',
		source: `function work(){
  const order=[]
  function dispose(){ order.push('dispose') }
  {
    using x = { [Symbol.dispose]: dispose }
    order.push('body')
  }
  return order.slice()
}
function run(){ return work() }`,
		fileName: 'diff-using.js',
		run: 'run()',
		execute: runtimeSupportsUsing,
	},
];
