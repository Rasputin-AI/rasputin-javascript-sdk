import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { rasputinOmitted } from '@rasputin-ai/core';
import { transformSource } from '@rasputin-ai/instrumentation';
import ts from 'typescript';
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

const transform = (source: string, fileName = 'safety.ts') => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/auto-instrumentation/fixtures', fileName),
	});
	if (!transformed) throw new Error('transform returned undefined');
	return transformed;
};

describe('instrumentation transform safety', () => {
	test('keeps a function-body use strict directive on the original function', () => {
		const source = `
function readThis() {
  'use strict';
  return this;
}
`;
		const { code } = transform(source, 'strict.ts');
		expect(code).toContain("'use strict'");
		const functionIndex = code.indexOf('function readThis');
		const directiveIndex = code.indexOf("'use strict'", functionIndex);
		const enterIndex = code.indexOf('.enter(', functionIndex);
		expect(directiveIndex).toBeGreaterThan(-1);
		expect(enterIndex).toBeGreaterThan(directiveIndex);
		const readThis = new Function(`${code}; return readThis;`)() as () => unknown;
		expect(readThis()).toBeUndefined();
	});

	test('rewrites computed destructuring parameters into valid JavaScript', () => {
		const source = `
let keys = 0;
const key = () => {
  keys += 1;
  return 'x';
};
const read = ({ [key()]: x }) => x;
`;
		const transformed = transform(source, 'computed-param.ts');
		const loaded = new Function(`${transformed.code}; return { read, getKeys: () => keys };`)() as {
			read: (value: { x: number }) => number;
			getKeys: () => number;
		};
		expect(loaded.read({ x: 7 })).toBe(7);
		expect(loaded.getKeys()).toBe(1);
	});

	test('returns undefined instead of invalid JavaScript when a transform cannot be parsed', () => {
		const transformed = transformSource('function ok() { return 1; }\n<<<', {
			filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/parse-fail.ts'),
		});
		expect(transformed).toBeUndefined();
	});

	test('returns transformed code when verifyTransform is off even if it cannot be parsed', () => {
		const source = 'function ok() { return 1; }\n<<<';
		const filePath = resolve('packages/node/tests/auto-instrumentation/fixtures/parse-fail.ts');
		expect(transformSource(source, { filePath, verifyTransform: false })).toBeDefined();
	});

	test('attaches an inline source map without adding a line', () => {
		const source = 'const add = (a, b) => a + b;\n';
		const { code } = transform(source, 'map.ts');
		expect(code.split('\n')).toHaveLength(source.split('\n').length);
		expect(code).toContain('sourceMappingURL=data:application/json;base64,');
	});

	test('inline source map does not comment out code appended after the file', () => {
		const source = 'const add = (a, b) => a + b;';
		const { code } = transform(source, 'map-oneline.ts');
		const add = new Function(`${code}; return add;`)() as (left: number, right: number) => number;
		expect(add(2, 3)).toBe(5);
	});

	test('keeps async functions async so parameter errors stay promised and construction throws', async () => {
		const source = `
async function f({x}) { return x; }
`;
		const { code } = transform(source, 'async-layer.ts');
		expect(code).toMatch(/async function f/);
		const f = new Function(`${code}; return f;`)() as (value?: { x: number }) => Promise<number>;
		const control = new Function(`${source}; return f;`)() as (value?: {
			x: number;
		}) => Promise<number>;
		const invoke = (fn: (value?: { x: number }) => Promise<number>) => {
			try {
				return { kind: 'value' as const, value: fn() };
			} catch (error) {
				return { kind: 'throw' as const, error };
			}
		};
		const instrumented = invoke(f);
		const original = invoke(control);
		expect(instrumented.kind).toBe(original.kind);
		if (instrumented.kind === 'value' && original.kind === 'value') {
			expect(instrumented.value).toBeInstanceOf(Promise);
			await expect(instrumented.value).rejects.toBeInstanceOf(TypeError);
			await expect(original.value).rejects.toBeInstanceOf(TypeError);
		}
		expect(() => Reflect.construct(Object(f), [])).toThrow();
		expect(() => Reflect.construct(Object(control), [])).toThrow();
	});

	test('arrow defaults and rest parameters keep application argument semantics', () => {
		const source = `
const withDefault = (x=7) => x;
const firstOf = ({x}) => x;
const restOf = ({x}, ...rest) => ({x, rest});
`;
		const { code } = transform(source, 'arrow-params.ts');
		const loaded = new Function(`${code}; return { withDefault, firstOf, restOf };`)() as {
			withDefault: (value?: number) => number;
			firstOf: (value: { x: number }, extra?: { x: number }) => number;
			restOf: (value: { x: number }, ...rest: unknown[]) => { x: number; rest: unknown[] };
		};
		expect(loaded.withDefault(3)).toBe(3);
		expect(loaded.firstOf({ x: 1 }, { x: 99 })).toBe(1);
		expect(loaded.restOf({ x: 1 }, 2, 3)).toEqual({ x: 1, rest: [2, 3] });
	});

	test('maps original columns through inserted wrappers', () => {
		const source = 'function f(){return boom();}';
		const { code } = transform(source, 'column-20.ts');
		const comment = /sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/.exec(code);
		if (!comment?.[1]) throw new Error('missing source map');
		const tracer = new TraceMap(JSON.parse(Buffer.from(comment[1], 'base64').toString('utf8')));
		const mapped = originalPositionFor(tracer, { line: 1, column: code.indexOf('boom()') });
		expect(mapped.column).toBe(source.indexOf('boom()'));
	});

	test('keeps the inline source map smaller than the source', () => {
		const source = Array.from(
			{ length: 20 },
			(_, index) => `function handler${index}(input) {\n  return input.count * ${index};\n}\n`,
		).join('');
		const { code } = transform(source, 'map-size.ts');
		const comment = /sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/.exec(code);
		if (!comment?.[1]) throw new Error('missing source map');
		expect(Buffer.from(comment[1], 'base64').length).toBeLessThan(source.length);
	});

	test('composes an upstream inline map at edit boundaries', () => {
		const source = 'export function load(){return boom();}';
		const emitted = ts.transpileModule(source, {
			fileName: 'orders.ts',
			compilerOptions: {
				target: ts.ScriptTarget.ES2022,
				module: ts.ModuleKind.ESNext,
				inlineSourceMap: true,
				inlineSources: true,
			},
		});
		const transformed = transformSource(emitted.outputText, {
			filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/orders.js'),
		});
		if (!transformed) throw new Error('transform returned undefined');
		const comment = /sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/.exec(
			transformed.code,
		);
		if (!comment?.[1]) throw new Error('missing source map');
		const tracer = new TraceMap(JSON.parse(Buffer.from(comment[1], 'base64').toString('utf8')));
		const mapped = originalPositionFor(tracer, {
			line: 1,
			column: transformed.code.indexOf('boom()'),
		});
		expect(mapped.source).toContain('orders.ts');
		expect(mapped.column).toBe(source.indexOf('boom()'));
	});

	test('async functions settle within one extra microtask of the original', async () => {
		const source = 'async function f(){return 1;}';
		const { code } = transform(source, 'async-ticks.ts');
		const f = new Function(`${code}; return f;`)() as () => Promise<number>;
		const control = new Function(`${source}; return f;`)() as () => Promise<number>;
		const ticks = async (fn: () => Promise<number>) => {
			let done = false;
			fn().then(() => {
				done = true;
			});
			let count = 0;
			while (!done && count < 20) {
				await Promise.resolve();
				count += 1;
			}
			return count;
		};
		const instrumented = await ticks(f);
		const original = await ticks(control);
		expect(instrumented).toBeGreaterThanOrEqual(original);
		expect(instrumented).toBeLessThanOrEqual(original + 1);
	});

	test('omits computed-parameter arguments so the key expression is not re-run', () => {
		const source = `
let keys = 0;
const key = () => {
  keys += 1;
  return 'id';
};
const lookup = ({ [key()]: id }) => id;
function work() {
  lookup({ id: 'ord_1' });
  throw new Error('computed-arg');
}
`;
		const { code } = transform(source, 'computed-arg.ts');
		expect(code).toMatch(/\.enter\(\d+,\[void 0\],true\)/);
		const loaded = new Function(`${code}; return { work, getKeys: () => keys };`)() as {
			work: () => void;
			getKeys: () => number;
		};
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom', name: 'computed-arg' }, loaded.work);
		} catch (error) {
			thrown = error;
		}
		uninstall();
		expect(loaded.getKeys()).toBe(1);
		const state = errorState(execution, thrown);
		const lookup = state?.events.find(
			(event) =>
				event.type === 'function_enter' &&
				state.functions.find((fn) => fn.functionId === event.functionId)?.name === 'lookup',
		);
		expect(lookup?.type === 'function_enter' ? lookup.args?.[0] : undefined).toEqual(
			rasputinOmitted(),
		);
	});
});
