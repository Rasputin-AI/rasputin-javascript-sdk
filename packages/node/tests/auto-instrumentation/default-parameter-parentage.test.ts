import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { definitionFromEncodedPlan } from '@rasputin-ai/recorder';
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

const fixture = (fileName: string) =>
	resolve('packages/node/tests/auto-instrumentation/fixtures', fileName);

const transform = (source: string, fileName: string) => {
	const transformed = transformSource(source, { filePath: fixture(fileName) });
	if (!transformed) throw new Error(`transform failed for ${fileName}`);
	return transformed;
};

const load = <T>(source: string, fileName: string, exports: string): T =>
	new Function(`${transform(source, fileName).code}; return ${exports};`)() as T;

const runPlain = <T>(source: string, exports: string): T =>
	new Function(`${source}; return ${exports};`)() as T;

const attributionOf = (
	state: { functions: Array<{ name: string; parentAttribution?: string }> } | undefined,
	name: string,
) => state?.functions.find((fn) => fn.name === name)?.parentAttribution;

const enters = (
	state:
		| {
				functions: Array<{ functionId: string; name: string }>;
				events: Array<{
					type: string;
					functionId?: string;
					callId?: number;
					parentCallId?: number;
				}>;
		  }
		| undefined,
) => {
	if (!state) return [];
	const nameOf = (functionId: string) =>
		state.functions.find((fn) => fn.functionId === functionId)?.name;
	return state.events
		.filter((event) => event.type === 'function_enter')
		.map((event) => ({
			name: nameOf(event.functionId ?? ''),
			callId: event.callId,
			parent: event.parentCallId,
		}));
};

const captureThrow = (source: string, fileName: string, exports: string) => {
	const run = load<() => never>(source, fileName, exports);
	const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
	const uninstall = installAutomaticExecutionRuntime(execution);
	let thrown: unknown;
	try {
		runScoped(execution, { kind: 'custom' }, () => run());
	} catch (error) {
		thrown = error;
	}
	uninstall();
	return errorState(execution, thrown);
};

describe('default-parameter parentage honesty', () => {
	const siblingSource = `
function inner(){ return 7 }
function outer(x = inner()){ return x }
function leaf(){ return 1 }
function run(){
  const value = outer();
  leaf();
  throw new Error('defaults');
}
`;

	test('plain and instrumented application results stay identical', () => {
		const source = `
function inner(){ return 7 }
function outer(x = inner()){ return x }
function literals(x = 1, y = 'x', z = null){ return [x, y, z] }
function nested(x = inner(), y = inner()){ return [x, y] }
function earlier(x = 1, y = x){ return y }
function destructured({ x } = { x: inner() }){ return x }
async function asyncInner(){ return 8 }
async function asyncOuter(x = asyncInner()){ return await x }
function boom(){ throw new Error('default-throw') }
function throwing(x = boom()){ return x }
function run(){
  return {
    outer: outer(),
    literals: literals(),
    nested: nested(),
    earlier: earlier(),
    destructured: destructured(),
    throwMessage: (() => { try { return throwing() } catch (error) { return error.message } })(),
  }
}
`;
		const plain = runPlain<() => unknown>(source, 'run');
		const instrumented = load<() => unknown>(source, 'default-param-app.ts', 'run');
		expect(instrumented()).toEqual(plain());
	});

	test('runtime parent IDs stay as observed at body entry and are marked only on affected functions', () => {
		const state = captureThrow(siblingSource, 'default-param-siblings.ts', 'run');
		const tree = enters(state);
		const runEnter = tree.find((event) => event.name === 'run');
		expect(runEnter).toBeDefined();
		expect(
			tree.filter((event) => event.parent === runEnter?.callId).map((event) => event.name),
		).toEqual(['inner', 'outer', 'leaf']);
		expect(attributionOf(state, 'outer')).toBe('pre_body_parameter_evaluation');
		expect(attributionOf(state, 'inner')).toBeUndefined();
		expect(attributionOf(state, 'leaf')).toBeUndefined();
		expect(attributionOf(state, 'run')).toBeUndefined();
		expect(state?.captureProfile.functionBoundaries).toBe('full');
		expect(
			tree.some(
				(event) =>
					event.name === 'inner' &&
					event.parent === tree.find((row) => row.name === 'outer')?.callId,
			),
		).toBe(false);
	});

	test('literal-only defaults stay fully attributed', () => {
		const source = `
function literals(x = 1, y = 'x', z = null){ return [x, y, z] }
function run(){
  literals();
  throw new Error('literals');
}
`;
		const transformed = transform(source, 'default-param-literals.ts');
		expect(
			transformed.delta.functions
				.filter((fn) => fn.instrumented !== false)
				.map((fn) => [fn.name, definitionFromEncodedPlan(fn.plan).parentAttribution]),
		).toEqual([
			['literals', undefined],
			['run', undefined],
		]);
		const state = captureThrow(source, 'default-param-literals.ts', 'run');
		expect(attributionOf(state, 'literals')).toBeUndefined();
		expect(state?.captureProfile.functionBoundaries).toBe('full');
	});

	test('marks multiple, nested, earlier-param, destructured, and async defaults', () => {
		const source = `
function inner(){ return 7 }
function multiple(a = inner(), b = inner()){ return [a, b] }
function earlier(x = 1, y = x){ return y }
function destructured({ x } = { x: inner() }){ return x }
async function asyncInner(){ return 8 }
async function asyncOuter(x = asyncInner()){ return await x }
function run(){
  multiple();
  earlier();
  destructured();
  throw new Error('shapes');
}
`;
		const transformed = transform(source, 'default-param-shapes.ts');
		const marked = Object.fromEntries(
			transformed.delta.functions.map((fn) => [
				fn.name,
				definitionFromEncodedPlan(fn.plan).parentAttribution,
			]),
		);
		expect(marked.multiple).toBe('pre_body_parameter_evaluation');
		expect(marked.earlier).toBe('pre_body_parameter_evaluation');
		expect(marked.destructured).toBe('pre_body_parameter_evaluation');
		expect(marked.asyncOuter).toBe('pre_body_parameter_evaluation');
		expect(marked.inner).toBeUndefined();
		expect(marked.asyncInner).toBeUndefined();
		expect(marked.run).toBeUndefined();
	});

	test('defaults that throw keep application behavior and do not invent a parent edge', () => {
		const source = `
function boom(){ throw new Error('default-throw') }
function outer(x = boom()){ return x }
function run(){ return outer() }
`;
		const plain = runPlain<() => never>(source, 'run');
		const instrumented = load<() => never>(source, 'default-param-throw.ts', 'run');
		expect(() => plain()).toThrow('default-throw');
		expect(() => instrumented()).toThrow('default-throw');
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () => instrumented());
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const state = errorState(execution, thrown);
		const tree = enters(state);
		expect(tree.map((event) => event.name)).toEqual(['run', 'boom']);
		expect(tree.some((event) => event.name === 'outer')).toBe(false);
		expect(tree.find((event) => event.name === 'boom')?.parent).toBe(
			tree.find((event) => event.name === 'run')?.callId,
		);
	});
});
