import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState } from '../src/browser-runtime.ts';
import { captureValue } from '../src/captured-value.ts';
import { expectFunction, loadBrowserInstrumented, startRuntime, withClick } from './helpers.ts';
import { createHostileObject } from './hostile.ts';

const primitiveObservations = (thrown: unknown): string[] => {
	const snapshot = getBrowserErrorState(thrown);
	return (snapshot?.events ?? []).flatMap((event) => {
		if (event.type !== 'expression_observed' || event.value.kind !== 'primitive') return [];
		return [String(event.value.value)];
	});
};

const enterArgs = (thrown: unknown, functionName: string) => {
	const snapshot = getBrowserErrorState(thrown);
	const enter = snapshot?.events.find((event) => {
		if (event.type !== 'function_enter') return false;
		const fn = snapshot.functions.find((item) => item.functionId === event.functionId);
		return fn?.name === functionName;
	});
	return enter && enter.type === 'function_enter' ? enter.args : undefined;
};

describe('browser privacy defaults', () => {
	test('objects and input-like values stay opaque', () => {
		expect(captureValue({ password: 'secret', email: 'a@b.c' })).toEqual({
			kind: 'opaque',
			jsType: 'object',
			array: false,
		});
		expect(captureValue({ tagName: 'INPUT', value: 'secret' })).toEqual({
			kind: 'opaque',
			jsType: 'object',
			array: false,
		});
	});

	test('strings are bounded', () => {
		const value = captureValue('x'.repeat(800));
		expect(value).toMatchObject({ kind: 'primitive', truncated: true, originalLength: 800 });
		if (value.kind === 'primitive' && typeof value.value === 'string') {
			expect(value.value.length).toBe(500);
		}
	});

	test('compile-time sentinel is redacted without treating other symbols as secrets', () => {
		expect(captureValue(Symbol.for('rasputin.redacted.v1'))).toEqual({ kind: 'redacted' });
		expect(captureValue(Symbol.for('other'))).toEqual({ kind: 'opaque', jsType: 'symbol' });
	});

	test('login(password, email) redacts the sensitive parameter only', () => {
		startRuntime();
		const source = `
function login(password, email) {
  throw new Error('login');
}
`;
		const instrumented = instrumentBrowserSource(source, 'login.js');
		expect(instrumented.code).toContain('Symbol.for("rasputin.redacted.v1")');
		expect(instrumented.code).toContain(
			'.enter(0,[Symbol.for("rasputin.redacted.v1"),email],false,login)',
		);
		expect(instrumented.code).not.toContain('.enter(0,arguments)');
		const { proxy, counts } = createHostileObject();
		const login = expectFunction(loadBrowserInstrumented(source, 'login.js', 'login'));
		let thrown: unknown;
		try {
			withClick(() => login(proxy, 'user@example.com'));
		} catch (error) {
			thrown = error;
		}
		expect(enterArgs(thrown, 'login')).toEqual([
			{ kind: 'redacted' },
			{ kind: 'primitive', value: 'user@example.com' },
		]);
		expect(counts).toEqual({
			get: 0,
			set: 0,
			has: 0,
			ownKeys: 0,
			getOwnPropertyDescriptor: 0,
			thenReads: 0,
			valueOf: 0,
			toString: 0,
		});
	});

	test('ordinary primitive args and a parameter named value stay capturable', () => {
		startRuntime();
		const source = `
function echo(value, count) {
  throw new Error('echo');
}
`;
		const echo = expectFunction(loadBrowserInstrumented(source, 'echo.js', 'echo'));
		let thrown: unknown;
		try {
			withClick(() => echo('safe', 3));
		} catch (error) {
			thrown = error;
		}
		expect(enterArgs(thrown, 'echo')).toEqual([
			{ kind: 'primitive', value: 'safe' },
			{ kind: 'primitive', value: 3 },
		]);
	});

	test('does not observe sensitive paths, DOM values, or query-bearing URLs', () => {
		startRuntime();
		const source = `
function explode(user, headers, input, location, document) {
  const email = user.email;
  const password = user.password;
  const authorization = headers.authorization;
  const typed = input.value;
  const text = input.textContent;
  const href = location.href;
  const search = location.search;
  const url = document.URL;
  throw new Error('privacy');
}
`;
		const explode = expectFunction(loadBrowserInstrumented(source, 'surfaces.js', 'explode'));
		let valueReads = 0;
		let emailReads = 0;
		let thrown: unknown;
		try {
			withClick(() =>
				explode(
					{
						get email() {
							emailReads += 1;
							return 'user@example.com';
						},
						password: 'hunter2',
					},
					{ authorization: 'Bearer abc' },
					{
						get value() {
							valueReads += 1;
							return 'typed-secret';
						},
						textContent: '<secret>',
					},
					{
						href: 'https://app.example/reset?token=abc',
						search: '?token=abc',
					},
					{ URL: 'https://app.example/reset?token=abc' },
				),
			);
		} catch (error) {
			thrown = error;
		}
		const observed = primitiveObservations(thrown);
		expect(observed).toContain('user@example.com');
		expect(observed).not.toContain('hunter2');
		expect(observed).not.toContain('Bearer abc');
		expect(observed).not.toContain('typed-secret');
		expect(observed).not.toContain('<secret>');
		expect(observed).not.toContain('https://app.example/reset?token=abc');
		expect(observed).not.toContain('?token=abc');
		expect(valueReads).toBe(1);
		expect(emailReads).toBe(1);
	});

	test('ordinary strings are not scanned for secrets', () => {
		startRuntime();
		const source = `
function note(text) {
  throw new Error('note');
}
`;
		const note = expectFunction(loadBrowserInstrumented(source, 'note.js', 'note'));
		let thrown: unknown;
		try {
			withClick(() => note('my password is hunter2'));
		} catch (error) {
			thrown = error;
		}
		expect(enterArgs(thrown, 'note')).toEqual([
			{ kind: 'primitive', value: 'my password is hunter2' },
		]);
	});
});
