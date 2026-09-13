import { afterEach, describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { uninstallBrowserRuntime } from '../src/browser-runtime.ts';
import {
	expectFunction,
	loadPlainAndBrowserInstrumented,
	probePath,
	startRuntime,
} from './helpers.ts';

const loadBoth = (source: string, fileName: string, expression: string) => {
	const compiled = instrumentBrowserSource(source, probePath(fileName));
	expect(compiled.verificationFailed).toBeUndefined();
	return {
		code: compiled.code,
		...loadPlainAndBrowserInstrumented(source, fileName, expression),
	};
};

const thrownOf = (run: () => unknown) => {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error('expected throw');
};

afterEach(() => {
	uninstallBrowserRuntime();
});

describe('producer-call application semantics', () => {
	test('.apply(arguments) matches plain JavaScript after init', () => {
		startRuntime();
		const source = `
function gather() {
  return Array.prototype.concat.apply([], arguments);
}
`;
		const { plain, instrumented, code } = loadBoth(source, 'apply-arguments.js', 'gather');
		expect(code).not.toContain('__rasputinM');
		expect(expectFunction(instrumented)('x', 'y')).toEqual(expectFunction(plain)('x', 'y'));
		expect(expectFunction(instrumented)('x', 'y')).toEqual(['x', 'y']);
	});

	test('.apply(arrayLike) matches plain JavaScript after init', () => {
		startRuntime();
		const source = `
function joinLike(list) {
  return String.prototype.concat.apply('', list);
}
`;
		const { plain, instrumented } = loadBoth(source, 'apply-arraylike.js', 'joinLike');
		const list = { 0: 'a', 1: 'b', length: 2 };
		expect(expectFunction(instrumented)(list)).toBe(expectFunction(plain)(list));
		expect(expectFunction(instrumented)(list)).toBe('ab');
	});

	test('.apply(typedArray) matches plain JavaScript after init', () => {
		startRuntime();
		const source = `
function fromBytes(bytes) {
  return String.fromCharCode.apply(null, bytes);
}
`;
		const { plain, instrumented } = loadBoth(source, 'apply-typed.js', 'fromBytes');
		const bytes = new Uint8Array([65, 66]);
		expect(expectFunction(instrumented)(bytes)).toBe(expectFunction(plain)(bytes));
		expect(expectFunction(instrumented)(bytes)).toBe('AB');
	});

	test('.call matches plain JavaScript after init', () => {
		startRuntime();
		const source = `
function bound(fn, receiver, value) {
  return fn.call(receiver, value);
}
`;
		const { plain, instrumented } = loadBoth(source, 'call-site.js', 'bound');
		const receiver = { id: 7 };
		const fn = function (this: { id: number }, value: unknown) {
			return { thisId: this.id, value };
		};
		expect(expectFunction(instrumented)(fn, receiver, 'ok')).toEqual(
			expectFunction(plain)(fn, receiver, 'ok'),
		);
	});

	test('JSON.parse argument assignment uses the original parse', () => {
		const source = `
function probe(text) {
  const original = JSON.parse;
  const replacement = function (value) {
    return { replaced: true, value };
  };
  try {
    return JSON.parse((JSON.parse = replacement, text));
  } finally {
    JSON.parse = original;
  }
}
`;
		const run = (boot: boolean) => {
			if (boot) startRuntime();
			else uninstallBrowserRuntime();
			const { plain, instrumented } = loadBoth(
				source,
				boot ? 'parse-order.js' : 'parse-order-pre.js',
				'probe',
			);
			const text = '{"ok":true}';
			return {
				plain: expectFunction(plain)(text),
				instrumented: expectFunction(instrumented)(text),
			};
		};
		const before = run(false);
		expect(before.instrumented).toEqual(before.plain);
		expect(before.instrumented).toEqual({ ok: true });
		const after = run(true);
		expect(after.instrumented).toEqual(after.plain);
		expect(after.instrumented).toEqual({ ok: true });
	});

	test('method getter runs once before argument evaluation', () => {
		startRuntime();
		const source = `
function probe(receiver) {
  return receiver.json((globalThis.__order.push('arg'), '{"a":1}'));
}
`;
		const { plain, instrumented } = loadBoth(source, 'getter-order.js', 'probe');
		const measure = (target: unknown) => {
			const order: string[] = [];
			Reflect.set(globalThis, '__order', order);
			const fn = function (this: { id: string }, value: unknown) {
				order.push('call');
				return { thisId: this.id, value };
			};
			const receiver = { id: 'recv' };
			Object.defineProperty(receiver, 'json', {
				configurable: true,
				get() {
					order.push('get');
					return fn;
				},
			});
			const result = expectFunction(target)(receiver);
			Reflect.deleteProperty(globalThis, '__order');
			return { result, order };
		};
		const plainRun = measure(plain);
		const instrumentedRun = measure(instrumented);
		expect(instrumentedRun.result).toEqual(plainRun.result);
		expect(instrumentedRun.order).toEqual(plainRun.order);
		expect(instrumentedRun.order).toEqual(['get', 'arg', 'call']);
		expect(instrumentedRun.result).toEqual({ thisId: 'recv', value: '{"a":1}' });
	});

	test('native json() Promise identity is preserved', async () => {
		startRuntime();
		const source = `
function read(response) {
  return response.json();
}
`;
		const { instrumented } = loadBoth(source, 'json-identity.js', 'read');
		const native = Response.prototype.json;
		const seen: unknown[] = [];
		Reflect.set(Response.prototype, 'json', function (this: Response) {
			const result = native.apply(this);
			seen.push(result);
			return result;
		});
		try {
			const response = new Response(JSON.stringify({ ok: true }), {
				headers: { 'content-type': 'application/json' },
			});
			const got = expectFunction(instrumented)(response);
			expect(got).toBe(seen[0]);
			await expect(got).resolves.toEqual({ ok: true });
		} finally {
			Reflect.set(Response.prototype, 'json', native);
		}
	});

	test('thrown JSON.parse errors keep identity with plain code', () => {
		startRuntime();
		const source = `
function parse(text) {
  return JSON.parse(text);
}
`;
		const { plain, instrumented } = loadBoth(source, 'parse-throw.js', 'parse');
		const plainError = thrownOf(() => expectFunction(plain)('not-json'));
		const instrumentedError = thrownOf(() => expectFunction(instrumented)('not-json'));
		expect(instrumentedError).toBeInstanceOf(SyntaxError);
		expect(plainError).toBeInstanceOf(SyntaxError);
		expect((instrumentedError as Error).message).toBe((plainError as Error).message);
	});

	test('pre-init guard and installed runtime agree on .json() this and result', async () => {
		const source = `
function read(response) {
  return response.json();
}
`;
		uninstallBrowserRuntime();
		const pre = loadBoth(source, 'json-pre.js', 'read');
		const preResponse = new Response(JSON.stringify({ n: 1 }), {
			headers: { 'content-type': 'application/json' },
		});
		const preResult = expectFunction(pre.instrumented)(preResponse);
		startRuntime();
		const post = loadBoth(source, 'json-post.js', 'read');
		const postResponse = new Response(JSON.stringify({ n: 1 }), {
			headers: { 'content-type': 'application/json' },
		});
		const postResult = expectFunction(post.instrumented)(postResponse);
		expect(await preResult).toEqual(await postResult);
		expect(await postResult).toEqual({ n: 1 });
	});

	test('non-function .json() throws an engine TypeError, not a helper message', () => {
		startRuntime();
		const source = `
function read(target) {
  return target.json();
}
`;
		const { plain, instrumented } = loadBoth(source, 'json-nonfn.js', 'read');
		const target = { json: 1 };
		const plainError = thrownOf(() => expectFunction(plain)(target));
		const instrumentedError = thrownOf(() => expectFunction(instrumented)(target));
		expect(plainError).toBeInstanceOf(TypeError);
		expect(instrumentedError).toBeInstanceOf(TypeError);
		expect((instrumentedError as Error).message).not.toBe('fn is not a function');
		expect((instrumentedError as Error).name).toBe((plainError as Error).name);
	});
});
