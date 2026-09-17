import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '../src/instrument-browser-source';
import { instrumentProvenanceSource } from '../src/instrument-provenance-source';
import { browserInstrumentationIsSafe } from '../src/verify-browser-source';

const instrument = (source: string, file: string) => {
	const result = instrumentBrowserSource(source, file);
	expect(result.verificationFailed).toBeUndefined();
	expect(browserInstrumentationIsSafe(file, source, result.code)).toBe(true);
	return result.code;
};

const evaluate = (code: string, expression: string) =>
	new Function(`${code}; return (${expression});`)();

const snapshotOf = (code: string, expression: string) => evaluate(code, expression) as unknown;

describe('V1 supported provenance call forms', () => {
	const source = `
let receiverReads = 0;
let methodReads = 0;
let argReads = 0;
let applyReads = 0;
const order = [];
const methods = [];
const boom = new Error('boom');
const client = {
  get post() {
    methodReads += 1;
    order.push('method');
    const fn = function (url) {
      order.push('call');
      if (url === 'throw') throw boom;
      return { thisName: this === client ? 'client' : this == null ? 'nullish' : 'other', url };
    };
    Object.defineProperty(fn, 'apply', {
      get() {
        applyReads += 1;
        throw new Error('Rasputin must not read fn.apply');
      },
    });
    methods.push(fn);
    return fn;
  }
};
const proxy = new Proxy(client, {
  get(target, key, receiver) {
    return Reflect.get(target, key, receiver);
  }
});
function mutateArg() {
  argReads += 1;
  order.push('arg');
  client.post = function (url) { return { mutated: true, url }; };
  return '/mutated';
}
function ident(fn, value) { return fn(value); }
function simple() { return client.post(mutateArg()); }
function proxied() { return proxy.post('/x'); }
function thisMethod() { return this.post('/x'); }
function runThrow() {
  try { return client.post('throw'); }
  catch (error) { return { same: error === boom, message: error.message }; }
}
function nonFunction() {
  const target = { json: 1 };
  return target.json();
}
function lookupThrow() {
  const target = {
    get post() { throw new Error('lookup'); }
  };
  return target.post('/x');
}
function argThrow() {
  return client.post((function () { throw new Error('arg'); })());
}
function overriddenApply() {
  function post() {
    return { value: 'correct', thisName: this === box ? 'box' : 'other' };
  }
  post.apply = () => 'wrong';
  const box = { post };
  return box.post();
}
`;

	test('identifier and obj.method / this.method keep single-evaluation semantics', () => {
		const code = instrument(source, 'supported-calls.js');
		expect(code).toContain('__rasputinP');
		const simpleSnap =
			'(function () { const result = simple(); return { result, order: order.slice(), methodReads, argReads, applyReads, methodCount: methods.length }; })()';
		expect(snapshotOf(code, simpleSnap)).toEqual(snapshotOf(source, simpleSnap));
		expect(snapshotOf(code, 'ident((value) => value, "ok")')).toBe('ok');
		expect(snapshotOf(code, 'proxied()')).toEqual(snapshotOf(source, 'proxied()'));
		const thisSnap = '(function () { return thisMethod.call(client); })()';
		expect(snapshotOf(code, thisSnap)).toEqual(snapshotOf(source, thisSnap));
		expect(snapshotOf(code, 'runThrow()')).toEqual({ same: true, message: 'boom' });
		expect(snapshotOf(code, 'overriddenApply()')).toEqual({ value: 'correct', thisName: 'box' });
	});

	test('non-function method, lookup throw, and argument throw match plain JavaScript', () => {
		const code = instrument(source, 'supported-errors.js');
		const thrown = (body: string, expression: string) => {
			try {
				evaluate(body, expression);
			} catch (error) {
				return error as Error;
			}
			throw new Error('expected throw');
		};
		const lookup = thrown(code, 'lookupThrow()');
		const plainLookup = thrown(source, 'lookupThrow()');
		expect(lookup.message).toBe(plainLookup.message);
		const arg = thrown(code, 'argThrow()');
		const plainArg = thrown(source, 'argThrow()');
		expect(arg.message).toBe(plainArg.message);
		const nonFn = thrown(code, 'nonFunction()');
		const plainNonFn = thrown(source, 'nonFunction()');
		expect(nonFn).toBeInstanceOf(TypeError);
		expect(plainNonFn).toBeInstanceOf(TypeError);
		expect(nonFn.message).not.toBe('fn is not a function');
	});

	test('await of a bound promise is tagged without rewriting a call', async () => {
		const asyncSource = `
async function run(client) {
  const pending = client.post();
  return await pending;
}
`;
		const code = instrument(asyncSource, 'supported-await-ident.js');
		expect(code).toContain('__rasputinA');
		expect(code).toContain('await ');
		expect(code).not.toContain('client.post?.');
		const result = { ok: true };
		const api = evaluate(code, 'run') as (client: {
			post: () => Promise<{ ok: boolean }>;
		}) => Promise<{ ok: boolean }>;
		expect(await api({ post: async () => result })).toBe(result);
	});

	test('await identifier and await obj.method keep promise identity and rejection identity', async () => {
		const asyncSource = `
const result = { ok: true };
const rejected = new Error('rejected');
const client = {
  post() { return Promise.resolve(result); },
  fail() { return Promise.reject(rejected); }
};
async function run() { return await client.post(); }
async function runIdent() {
  const fetchResult = function load() { return Promise.resolve(result); };
  return await fetchResult();
}
async function runFail() {
  try { return await client.fail(); }
  catch (error) { return { same: error === rejected, message: error.message }; }
}
async function runThis() { return await this.post(); }
`;
		const code = instrument(asyncSource, 'supported-await.js');
		expect(code).toContain('__rasputinA');
		const api = evaluate(code, '{ run, runIdent, runFail, runThis, client, result }') as {
			run: () => Promise<unknown>;
			runIdent: () => Promise<unknown>;
			runFail: () => Promise<{ same: boolean; message: string }>;
			runThis: () => Promise<unknown>;
			client: { post: () => Promise<unknown> };
			result: { ok: boolean };
		};
		const plain = evaluate(asyncSource, '{ run, runIdent, runFail, client, result }') as typeof api;
		expect(await api.run()).toBe(api.result);
		expect(await plain.run()).toBe(plain.result);
		expect(await api.runIdent()).toBe(api.result);
		expect(await api.runThis.call(api.client)).toBe(api.result);
		expect(await api.runFail()).toEqual({ same: true, message: 'rejected' });
		expect(await plain.runFail()).toEqual({ same: true, message: 'rejected' });
	});

	test('await microtask order matches plain JavaScript', async () => {
		const asyncSource = `
const order = [];
const client = {
  post() {
    order.push('call');
    return Promise.resolve('ok');
  }
};
async function run() {
  queueMicrotask(() => order.push('micro'));
  const value = await client.post();
  order.push(value);
  return order.slice();
}
`;
		const code = instrument(asyncSource, 'supported-microtask.js');
		const instrumented = evaluate(code, 'run') as () => Promise<string[]>;
		const plain = evaluate(asyncSource, 'run') as () => Promise<string[]>;
		expect(await instrumented()).toEqual(await plain());
		expect(await evaluate(code, 'run()')).toEqual(['call', 'micro', 'ok']);
	});
});

describe('V1 unsupported provenance call forms', () => {
	const unsupported = `
function chained() { return foo.bar.baz('/x'); }
function grouped() { return (getClient()).post('/x'); }
function called() { return getClient().post('/x'); }
function parenthesized() { return (client.post)('/x'); }
function computed(key) { return client[key]('/x'); }
function optional() { return client?.post('/x'); }
function optionalCall() { return client.post?.('/x'); }
function withCall(fn) { return fn.call(client, '/x'); }
function withApply(fn) { return fn.apply(client, ['/x']); }
async function awaitComplex() { return await getClient().post('/x'); }
async function awaitChained() { return await foo.bar.baz('/x'); }
const foo = { bar: { baz: (url) => url } };
const client = { post: (url) => url };
function getClient() { return client; }
`;

	test('leaves complex calls in the emitted source and skips provenance', () => {
		const result = instrumentBrowserSource(unsupported, 'unsupported-calls.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(browserInstrumentationIsSafe('unsupported-calls.js', unsupported, result.code)).toBe(
			true,
		);
		const code = result.code;
		expect(code).toContain('foo.bar.baz(');
		expect(code).toContain('(getClient()).post(');
		expect(code).toContain('getClient().post(');
		expect(code).toContain('(client.post)(');
		expect(code).toContain('client[key](');
		expect(code).toContain('client?.post(');
		expect(code).toContain('client.post?.(');
		expect(code).toContain('fn.call(');
		expect(code).toContain('fn.apply(');
		expect(code).toContain('getClient().post(');
		expect(code).toContain('foo.bar.baz(');
		expect(code).not.toContain('__rasputinA');
		expect(code).not.toMatch(/__rasputinP\([^)]*getClient\(\)\.post/);
		expect(code).not.toMatch(/__rasputinP\([^)]*foo\.bar\.baz/);
		expect(code).not.toMatch(/__rasputinP\([^)]*\(client\.post\)/);
		const provenance = instrumentProvenanceSource(unsupported, 'node_modules/unsupported.js');
		expect(provenance.provenanceSkippedComplexCall).toBeGreaterThan(0);
	});

	test('unsupported forms keep plain-JS results and lose provenance only', () => {
		const code = instrument(unsupported, 'unsupported-eval.js');
		const snap =
			'(function () { return { chained: chained(), grouped: grouped(), called: called(), paren: parenthesized(), computed: computed("post"), optional: optional(), optionalCall: optionalCall() }; })()';
		expect(snapshotOf(code, snap)).toEqual(snapshotOf(unsupported, snap));
		const callSnap = '(function () { return withCall(client.post); })()';
		expect(snapshotOf(code, callSnap)).toEqual(snapshotOf(unsupported, callSnap));
		const applySnap = '(function () { return withApply(client.post); })()';
		expect(snapshotOf(code, applySnap)).toEqual(snapshotOf(unsupported, applySnap));
	});

	test('element-access JSON.parse and .json stay untouched', () => {
		const source = `
function parse(text) { return JSON['parse'](text); }
function read(response) { return response['json'](); }
`;
		const result = instrumentBrowserSource(source, 'element-producer.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).toContain("JSON['parse'](");
		expect(result.code).toContain("response['json'](");
		expect(result.code).not.toContain('__rasputinM');
	});
});

describe('await/provenance temporary names', () => {
	test('await slot uses uniqueName when __rasputinS already exists', async () => {
		const source = `
var __rasputinS = 1;
async function run(client) {
  return await client.post('/x');
}
`;
		const result = instrumentBrowserSource(source, 'slot-collision.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(browserInstrumentationIsSafe('slot-collision.js', source, result.code)).toBe(true);
		expect(result.code).toContain('var __rasputinS = 1');
		expect(result.code).toMatch(/var __rasputinS_+/);
		expect(result.code).not.toMatch(/var __rasputinS;/);
		const api = evaluate(result.code, '{ run, slot: __rasputinS }') as {
			run: (client: { post: (url: string) => Promise<string> }) => Promise<string>;
			slot: number;
		};
		expect(api.slot).toBe(1);
		expect(await api.run({ post: async (url) => url })).toBe('/x');
	});
});
