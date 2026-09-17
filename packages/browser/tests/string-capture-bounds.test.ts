import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState, getBrowserRuntimeState } from '../src/browser-runtime.ts';
import { captureValue, MAX_BROWSER_STRING_LENGTH } from '../src/captured-value.ts';
import { expectFunction, loadBrowserInstrumented, startRuntime, withClick } from './helpers.ts';

describe('browser string bounds and sensitive reads', () => {
	test('long strings keep a preview, original length, and truncated reason', () => {
		const long = 'secret-payload-'.repeat(1_000);
		expect(long.length).toBeGreaterThan(MAX_BROWSER_STRING_LENGTH);
		expect(captureValue(long)).toEqual({
			kind: 'primitive',
			value: long.slice(0, MAX_BROWSER_STRING_LENGTH),
			originalLength: long.length,
			truncated: true,
			reason: 'max_string_length',
		});
	});

	test('instrumented arguments do not retain a 10MB string', () => {
		startRuntime();
		const source = `
function explode(blob) {
  throw new Error('sized');
}
`;
		const explode = expectFunction(loadBrowserInstrumented(source, 'string-arg.js', 'explode'));
		const blob = 'x'.repeat(10_000_000);
		let thrown: unknown;
		try {
			withClick(() => explode(blob));
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		const enter = snapshot?.events.find((event) => event.type === 'function_enter');
		const arg = enter && enter.type === 'function_enter' ? enter.args?.[0] : undefined;
		expect(arg).toEqual({
			kind: 'primitive',
			value: 'x'.repeat(MAX_BROWSER_STRING_LENGTH),
			originalLength: 10_000_000,
			truncated: true,
			reason: 'max_string_length',
		});
	});

	test('sensitive static property reads are not observed as primitives', () => {
		startRuntime();
		const source = `
function explode(input) {
  const email = input.email;
  const password = input.password;
  const authorization = input.authorization;
  const cookie = input.cookie;
  const token = input.token;
  const apiKey = input.apiKey;
  const databaseUrl = input.databaseUrl;
  throw new Error('redact');
}
`;
		const explode = expectFunction(
			loadBrowserInstrumented(source, 'string-sensitive.js', 'explode'),
		);
		let thrown: unknown;
		try {
			withClick(() =>
				explode({
					email: 'user@example.com',
					password: 'hunter2',
					authorization: 'Bearer abc',
					cookie: 'sid=1',
					token: 'tok',
					apiKey: 'key',
					databaseUrl: 'postgres://hidden',
				}),
			);
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		const observed = (snapshot?.events ?? []).flatMap((event) => {
			if (event.type !== 'expression_observed' || event.value.kind !== 'primitive') return [];
			return [String(event.value.value)];
		});
		expect(observed).toContain('user@example.com');
		expect(observed).not.toContain('hunter2');
		expect(observed).not.toContain('Bearer abc');
		expect(observed).not.toContain('sid=1');
		expect(observed).not.toContain('tok');
		expect(observed).not.toContain('key');
		expect(observed).not.toContain('postgres://hidden');
		expect(getBrowserRuntimeState().stats.expressionObservations).toBeGreaterThan(0);
	});
});
