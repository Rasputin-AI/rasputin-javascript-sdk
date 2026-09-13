import { resolve } from 'node:path';
import { instrumentBrowserSource, transformSource } from '@rasputin-ai/instrumentation';
import {
	RasputinBrowserInit,
	registerBrowserIdentities,
	resetBrowserRuntime,
} from '../src/browser-runtime.ts';
import { tagJsonParseResult } from '../src/captured-value.ts';

/**
 * `new Function` and `typeof === 'function'` both produce TS `Function`, which is
 * not callable with `unknown[]`. This is the isolated lib-DOM/Function boundary.
 */
export type UnknownFunction = (...args: unknown[]) => unknown;

type TestWindowHost = {
	window?: {
		event?: object;
	};
};

type JsonParse = (
	text: string,
	reviver?: (this: unknown, key: string, value: unknown) => unknown,
) => unknown;

const JSON_PARSE_TAGGED = Symbol.for('rasputin.test.json.parse');

export const expectFunction = (value: unknown): UnknownFunction => {
	if (typeof value !== 'function') throw new Error('expected function');
	return value as UnknownFunction;
};

export const expectPromise = (value: unknown): Promise<unknown> => {
	if (!(value instanceof Promise)) throw new Error('expected Promise');
	return value;
};

export const probePath = (name: string) => resolve(import.meta.dir, 'fixtures', name);

export const transform = (source: string, fileName: string) => {
	const transformed = transformSource(source, { filePath: probePath(fileName) });
	if (!transformed) throw new Error(`transform failed for ${fileName}`);
	return transformed;
};

export const loadInstrumented = (source: string, fileName: string, expression: string): unknown => {
	const transformed = transform(source, fileName);
	return new Function(`${transformed.code}; return (${expression});`)();
};

export const loadPlainAndInstrumented = (source: string, fileName: string, expression: string) => ({
	plain: new Function(`${source}; return (${expression});`)(),
	instrumented: loadInstrumented(source, fileName, expression),
});

export const loadBrowserInstrumented = (
	source: string,
	fileName: string,
	expression: string,
): unknown => {
	const instrumented = instrumentBrowserSource(source, probePath(fileName));
	if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
	return new Function(`${instrumented.code}; return (${expression});`)();
};

export const loadPlainAndBrowserInstrumented = (
	source: string,
	fileName: string,
	expression: string,
) => ({
	plain: new Function(`${source}; return (${expression});`)(),
	instrumented: loadBrowserInstrumented(source, fileName, expression),
});

export const withWindowEvent = <T>(event: object, run: () => T): T => {
	const root = globalThis as TestWindowHost;
	const previous = root.window;
	root.window = { event };
	try {
		return run();
	} finally {
		if (previous) root.window = previous;
		else Reflect.deleteProperty(root, 'window');
	}
};

export const withClick = <T>(run: () => T): T =>
	withWindowEvent({ type: 'click', isTrusted: true }, run);

const isJsonParse = (value: unknown): value is JsonParse => typeof value === 'function';

let uninstallJsonParseTag = () => {};

const installJsonParseTag = (): (() => void) => {
	const json = Reflect.get(globalThis, 'JSON');
	if (!json || typeof json !== 'object') return () => {};
	const current = Reflect.get(json, 'parse');
	if (!isJsonParse(current)) return () => {};
	if (Reflect.get(current, JSON_PARSE_TAGGED) === true) return () => {};
	const original = current;
	const wrapped: JsonParse = (text, reviver) => {
		if (typeof reviver === 'function') return original.call(json, text, reviver);
		const result = original.call(json, text);
		tagJsonParseResult(result);
		return result;
	};
	Reflect.set(wrapped, JSON_PARSE_TAGGED, true);
	try {
		Reflect.set(json, 'parse', wrapped);
	} catch {
		return () => {};
	}
	return () => {
		try {
			if (Reflect.get(json, 'parse') === wrapped) Reflect.set(json, 'parse', original);
		} catch {
			// Leave a failed restore in place; do not throw from JSON.parse teardown.
		}
	};
};

export const startRuntime = (
	options?: Parameters<typeof RasputinBrowserInit>[0] & { tagJsonParse?: boolean },
) => {
	uninstallJsonParseTag();
	uninstallJsonParseTag = () => {};
	resetBrowserRuntime();
	const { tagJsonParse, ...runtimeOptions } = options ?? {};
	const started = RasputinBrowserInit({ settlingMs: 20, holdMs: 2_000, ...runtimeOptions });
	if (tagJsonParse) uninstallJsonParseTag = installJsonParseTag();
	return started;
};

export const waitForSettling = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
