import { afterEach, describe, expect, test } from 'bun:test';
import {
	ASYNC_CONTEXT_FRAME_FLAG,
	ASYNC_CONTEXT_FRAME_WARNING_SUPPRESS_ENV,
	missingAsyncContextFrameWarning,
	warnIfMissingAsyncContextFrame,
} from '../../src/execution-recorder/warn-missing-async-context-frame';

const warnedSymbol = Symbol.for('rasputin.asyncContextFrameWarning');

afterEach(() => {
	Reflect.deleteProperty(globalThis, warnedSymbol);
	delete process.env[ASYNC_CONTEXT_FRAME_WARNING_SUPPRESS_ENV];
});

describe('AsyncContextFrame guidance', () => {
	test('recommends the Node 22 flag and stays quiet on Bun, Node 24, and the flag', () => {
		expect(
			missingAsyncContextFrameWarning({
				node: '22.19.0',
				execArgv: [],
			}),
		).toContain(ASYNC_CONTEXT_FRAME_FLAG);
		expect(
			missingAsyncContextFrameWarning({
				bun: '1.3.13',
				node: '22.19.0',
				execArgv: [],
			}),
		).toBeUndefined();
		expect(
			missingAsyncContextFrameWarning({
				node: '24.19.0',
				execArgv: [],
			}),
		).toBeUndefined();
		expect(
			missingAsyncContextFrameWarning({
				node: '22.19.0',
				execArgv: [ASYNC_CONTEXT_FRAME_FLAG],
			}),
		).toBeUndefined();
		expect(
			missingAsyncContextFrameWarning({
				node: '22.19.0',
				execArgv: [],
				nodeOptions: ASYNC_CONTEXT_FRAME_FLAG,
			}),
		).toBeUndefined();
	});

	test('can be suppressed', () => {
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message?: unknown) => {
			warnings.push(String(message));
		};
		try {
			process.env[ASYNC_CONTEXT_FRAME_WARNING_SUPPRESS_ENV] = '1';
			warnIfMissingAsyncContextFrame();
			expect(warnings).toHaveLength(0);
		} finally {
			console.warn = originalWarn;
		}
	});
});
