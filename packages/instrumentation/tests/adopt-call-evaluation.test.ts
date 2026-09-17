import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '../src/instrument-browser-source';
import { browserInstrumentationIsSafe } from '../src/verify-browser-source';

const source = `
let receiverReads = 0;
let methodReads = 0;
let proxyGets = 0;
let argReads = 0;
const order = [];
const methods = [];
const client = {
  get post() {
    methodReads += 1;
    order.push('method');
    const fn = function (url) {
      order.push('call');
      return { thisName: this === client ? 'client' : this == null ? 'nullish' : 'other', url };
    };
    methods.push(fn);
    return fn;
  }
};
const proxy = new Proxy(client, {
  get(target, key, receiver) {
    proxyGets += 1;
    return Reflect.get(target, key, receiver);
  }
});
function getClient() {
  receiverReads += 1;
  order.push('receiver');
  return client;
}
function getProxy() {
  receiverReads += 1;
  return proxy;
}
function boomReceiver() {
  receiverReads += 1;
  throw new Error('receiver');
}
const throwingLookup = {
  get post() {
    methodReads += 1;
    throw new Error('lookup');
  }
};
function mutateArg() {
  argReads += 1;
  order.push('arg');
  client.post = function (url) { return { mutated: true, url }; };
  return '/mutated';
}
function simple() {
  return client.post(mutateArg());
}
function ident(fn, value) {
  return fn(value);
}
function chained() {
  return foo.bar.baz('/x');
}
const foo = { bar: { baz: (url) => url } };
function parenthesized() {
  return (client.post)('/x');
}
function calledReceiver() {
  return getClient().post('/x');
}
function groupedReceiver() {
  return (getClient()).post('/x');
}
function proxyReceiver() {
  return getProxy().post('/x');
}
function boomCall() {
  return boomReceiver().post('/x');
}
function lookupCall() {
  return throwingLookup.post('/x');
}
function thisMethod() {
  return this.post('/x');
}
function runShared() {
  const results = {
    called: calledReceiver(),
    grouped: groupedReceiver(),
    proxied: proxyReceiver(),
    paren: parenthesized(),
    chained: chained(),
  };
  try { boomCall(); } catch (error) { results.boom = error.message; }
  try { lookupCall(); } catch (error) { results.lookup = error.message; }
  results.counts = {
    receiverReads: receiverReads,
    methodReads: methodReads,
    proxyGets: proxyGets,
    methods: methods.length,
  };
  return results;
}
`;

const instrument = (file: string) => {
	const result = instrumentBrowserSource(source, file);
	expect(result.verificationFailed).toBeUndefined();
	expect(browserInstrumentationIsSafe(file, source, result.code)).toBe(true);
	return result.code;
};

const evaluate = (code: string, expression: string) =>
	new Function(`${code}; return (${expression});`)() as Record<string, unknown>;

describe('adopt call evaluation', () => {
	test('leaves complex callees unwrapped', () => {
		const code = instrument('complex-callees.js');
		expect(code).toContain('foo.bar.baz(');
		expect(code).toContain('(client.post)(');
		expect(code).toContain('getClient().post(');
		expect(code).toContain('(getClient()).post(');
		expect(code).toContain('getProxy().post(');
		expect(code).toContain('boomReceiver().post(');
		expect(code).not.toMatch(/__rasputinP\(getClient\(\)\.post/);
		expect(code).not.toMatch(/__rasputinP\(foo\.bar\.baz/);
		expect(code).not.toMatch(/__rasputinP\(\(client\.post\)/);
	});

	test('simple identifier and obj.method still adopt once', () => {
		const code = instrument('simple-adopt.js');
		expect(code).toContain('__rasputinP');
		expect(code).not.toMatch(/__rasputinP\([^)]*client\.post\)/);
		const api = evaluate(code, '{ simple, ident, client }');
		const simple = api.simple as () => { thisName: string; url: string; mutated?: boolean };
		const ident = api.ident as (fn: (value: string) => string, value: string) => string;
		expect(simple()).toEqual({ thisName: 'client', url: '/mutated' });
		expect(ident((value) => value, 'ok')).toBe('ok');
	});

	test('receiver, method, and arguments match plain JavaScript', () => {
		const code = instrument('order.js');
		const snapshot =
			'(function () { const result = simple(); return { result, order: order.slice(), methodReads, argReads, methodCount: methods.length }; })()';
		const instrumented = evaluate(code, snapshot);
		const plain = evaluate(source, snapshot);
		expect(instrumented).toEqual(plain);
		expect(instrumented.result).toEqual({ thisName: 'client', url: '/mutated' });
		expect(instrumented.order).toEqual(['method', 'arg', 'call']);
		expect(instrumented.methodReads).toBe(1);
		expect(instrumented.argReads).toBe(1);
		expect(instrumented.methodCount).toBe(1);
	});

	test('complex receivers keep plain-JS reads, throws, and this', () => {
		const code = instrument('complex-reads.js');
		const instrumented = evaluate(code, 'runShared()');
		const plain = evaluate(source, 'runShared()');
		expect(instrumented).toEqual(plain);
		expect(instrumented.called).toEqual({ thisName: 'client', url: '/x' });
		expect(instrumented.grouped).toEqual({ thisName: 'client', url: '/x' });
		expect(instrumented.proxied).toEqual({ thisName: 'other', url: '/x' });
		expect(instrumented.paren).toEqual({ thisName: 'client', url: '/x' });
		expect(instrumented.chained).toBe('/x');
		expect(instrumented.boom).toBe('receiver');
		expect(instrumented.lookup).toBe('lookup');
		expect(instrumented.counts).toEqual({
			receiverReads: 4,
			methodReads: 5,
			proxyGets: 1,
			methods: 4,
		});
	});

	test('this.method keeps the receiver as this', () => {
		const code = instrument('this-method.js');
		const api = evaluate(code, '{ thisMethod, client }');
		const bound = (api.thisMethod as () => { thisName: string }).bind(api.client);
		expect(bound().thisName).toBe('client');
	});
});

const applySource = `
let applyReads = 0;
let methodReads = 0;
let argReads = 0;
const order = [];
const boom = new Error('boom');
function post(url) {
  order.push('call');
  if (url === 'throw') throw boom;
  return { value: 'correct', thisName: this === client ? 'client' : 'other', url };
}
Object.defineProperty(post, 'apply', {
  get() {
    applyReads += 1;
    throw new Error('Rasputin must not read fn.apply');
  },
});
const client = {
  get post() {
    methodReads += 1;
    order.push('method');
    return post;
  }
};
function arg() {
  argReads += 1;
  order.push('arg');
  return '/x';
}
function run() {
  return client.post(arg());
}
function runThrow() {
  try { return client.post('throw'); }
  catch (error) { return { same: error === boom, message: error.message }; }
}
`;

describe('simple method adopt invoke', () => {
	test('does not read fn.apply', () => {
		const result = instrumentBrowserSource(applySource, 'apply-getter.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(browserInstrumentationIsSafe('apply-getter.js', applySource, result.code)).toBe(true);
		expect(result.code).toContain('Reflect.apply(');
		expect(result.code).not.toMatch(/__rasputinC\w*\.apply\(/);
		const snapshot =
			'(function () { const result = run(); return { result, applyReads, methodReads, argReads, order: order.slice() }; })()';
		const instrumented = evaluate(result.code, snapshot);
		const plain = evaluate(applySource, snapshot);
		expect(instrumented).toEqual(plain);
		expect(instrumented.result).toEqual({ value: 'correct', thisName: 'client', url: '/x' });
		expect(instrumented.applyReads).toBe(0);
		expect(instrumented.methodReads).toBe(1);
		expect(instrumented.argReads).toBe(1);
		expect(instrumented.order).toEqual(['method', 'arg', 'call']);
	});

	test('overridden apply is not used', () => {
		const source = `
function post() {
  return { value: 'correct', thisName: this === client ? 'client' : 'other' };
}
post.apply = () => 'wrong';
const client = { post };
function run() {
  return client.post();
}
`;
		const result = instrumentBrowserSource(source, 'apply-override.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(browserInstrumentationIsSafe('apply-override.js', source, result.code)).toBe(true);
		expect(result.code).toContain('Reflect.apply(');
		const instrumented = evaluate(result.code, 'run()');
		const plain = evaluate(source, 'run()');
		expect(instrumented).toEqual(plain);
		expect(instrumented).toEqual({ value: 'correct', thisName: 'client' });
	});

	test('thrown error identity matches the function body', () => {
		const result = instrumentBrowserSource(applySource, 'apply-throw.js');
		expect(result.verificationFailed).toBeUndefined();
		const instrumented = evaluate(result.code, 'runThrow()');
		const plain = evaluate(applySource, 'runThrow()');
		expect(instrumented).toEqual(plain);
		expect(instrumented).toEqual({ same: true, message: 'boom' });
	});
});
