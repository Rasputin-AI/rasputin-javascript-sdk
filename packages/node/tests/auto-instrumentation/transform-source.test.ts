import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { definitionFromEncodedPlan } from '@rasputin-ai/recorder';
import { installAutomaticExecutionRuntime } from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/index';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

const fixturePath = (name: string) =>
	resolve('packages/node/tests/auto-instrumentation/fixtures', name);

describe('automatic source instrumentation', () => {
	test('captures ordinary, arrow, method, and nested async function boundaries', async () => {
		const source = `
const add = (a, b) => a + b;
async function load(id) { await Promise.resolve(); return { id, total: add(1, 2) }; }
const service = { async fail(id) { await load(id); throw new Error('automatic failure'); } };
`;
		const transformed = transformSource(source, {
			filePath: fixturePath('orders.ts'),
		});
		expect(transformed).toBeDefined();
		expect(transformed?.code.split('\n')).toHaveLength(source.split('\n').length);
		expect(transformed?.delta.functions.map((fn) => fn.name).sort()).toEqual([
			'add',
			'fail',
			'load',
		]);
		expect(transformed?.delta.functions.find((fn) => fn.name === 'add')?.params).toEqual([
			{ kind: 'identifier', name: 'a' },
			{ kind: 'identifier', name: 'b' },
		]);

		const service = new Function(`${transformed?.code}; return service;`)() as {
			fail: (id: string) => Promise<void>;
		};
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom', name: 'automatic-test' }, () =>
				service.fail('ord_1'),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();

		const state = errorState(execution, thrown);
		const ids = Object.fromEntries(
			(state?.functions ?? []).map((definition) => [definition.name, definition.functionId]),
		);
		expect(state?.events).toMatchObject([
			{ type: 'function_enter', functionId: ids.fail, args: ['ord_1'] },
			{
				type: 'function_enter',
				functionId: ids.load,
				args: ['ord_1'],
				parentCallId: 1,
			},
			{
				type: 'function_enter',
				functionId: ids.add,
				args: [1, 2],
				parentCallId: 2,
			},
			{ type: 'function_exit', callId: 3, returnValue: 3 },
			{ type: 'function_exit', callId: 2 },
			{ type: 'function_throw', callId: 1 },
		]);
		expect(state?.functions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'fail',
					source: expect.objectContaining({
						packageName: '@rasputin-ai/node',
						packageRelativePath: 'tests/auto-instrumentation/fixtures/orders.ts',
					}),
				}),
			]),
		);
	});

	test('reconstructs object and array destructuring as the captured argument shape', async () => {
		const source = `
const fail = async ({ session: { organizationId }, contextId }, [first, ...rest]) => {
	throw new Error(organizationId + contextId + first + rest.length);
};
`;
		const transformed = transformSource(source, {
			filePath: fixturePath('handler.ts'),
		});
		const fail = new Function(`${transformed?.code}; return fail;`)() as (
			context: { session: { organizationId: string }; contextId: string },
			values: number[],
		) => Promise<void>;
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom' }, () =>
				fail({ session: { organizationId: 'org_1' }, contextId: 'ctx_1' }, [1, 2, 3]),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();

		const state = errorState(execution, thrown);
		const definition = state?.functions.find((candidate) => candidate.name === 'fail');
		const enter = state?.events.find((event) => event.type === 'function_enter');
		expect(enter).toMatchObject({
			functionId: definition?.functionId,
			args: [{ session: { organizationId: 'org_1' }, contextId: 'ctx_1' }, [1, 2, 3]],
		});
		expect(transformed?.delta.functions[0]?.params).toEqual([
			{
				kind: 'object',
				properties: [
					{
						key: 'session',
						binding: {
							kind: 'object',
							properties: [
								{
									key: 'organizationId',
									binding: { kind: 'identifier', name: 'organizationId' },
								},
							],
						},
					},
					{ key: 'contextId', binding: { kind: 'identifier', name: 'contextId' } },
				],
			},
			{
				kind: 'array',
				elements: [
					{ kind: 'identifier', name: 'first' },
					{ kind: 'rest', binding: { kind: 'identifier', name: 'rest' } },
				],
			},
		]);
	});

	test('identifies source from its owning package instead of the process directory', async () => {
		const servicePath = resolve('fixtures/src/company-wallets.ts');
		const transformed = transformSource(
			`export const findMany = async (organizationId) => { throw new Error(organizationId); };`,
			{ filePath: servicePath },
		);
		const runnable = transformed?.code.replace('export const', 'const');
		const findMany = new Function(`${runnable}; return findMany;`)() as (
			organizationId: string,
		) => Promise<void>;
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom' }, () => findMany('org_1'));
		} catch (error) {
			thrown = error;
		}
		uninstall();

		const state = errorState(execution, thrown);
		const definition = state?.functions.find((candidate) => candidate.name === 'findMany');
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			functionId: definition?.functionId,
			args: ['org_1'],
		});
		expect(definition?.source).toMatchObject({
			packageRelativePath: 'src/company-wallets.ts',
		});
	});

	test('records transformed source from a sibling workspace package', async () => {
		const transformed = transformSource(`const fail = () => { throw new Error('nope'); };`, {
			filePath: resolve('packages/core/src/sibling-workspace-fixture.ts'),
		});
		const fail = new Function(`${transformed?.code}; return fail;`)() as () => void;
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom' }, fail);
		} catch (error) {
			thrown = error;
		}
		uninstall();

		const state = errorState(execution, thrown);
		expect(state?.events.map((event) => event.type)).toEqual(['function_enter', 'function_throw']);
		expect(state?.functions[0]?.source).toMatchObject({
			packageName: '@rasputin-ai/core',
			packageRelativePath: 'src/sibling-workspace-fixture.ts',
		});
	});

	test('collapses a large inline map while retaining the enclosing final result', () => {
		const source = `const transformWallets = (wallets) => wallets.map((wallet) => ({ ...wallet, balance_units: 2 }));`;
		const transformed = transformSource(source, {
			filePath: fixturePath('wallets.ts'),
		});
		const transformWallets = new Function(`${transformed?.code}; return transformWallets;`)() as (
			wallets: { id: number; balance_units: string }[],
		) => { id: number; balance_units: number }[];
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'http' }, () => {
				transformWallets(
					Array.from({ length: 1_001 }, (_, index) => ({
						id: index,
						balance_units: String(index),
					})),
				);
				throw new Error('response validation failed');
			});
		} catch (error) {
			thrown = error;
		}
		uninstall();

		const state = errorState(execution, thrown);
		const callback = state?.functions.find((definition) => definition.name === 'anonymous');
		const callbackId = state?.events.find((event) => event.type === 'function_calls_suppressed');
		expect(callbackId).toMatchObject({
			type: 'function_calls_suppressed',
			functionId: callback?.functionId,
			parentCallId: 1,
			suppressedCallCount: 1000,
		});
		const parentExit = state?.events.find(
			(event) => event.type === 'function_exit' && event.callId === 1,
		);
		expect(parentExit).toMatchObject({
			type: 'function_exit',
			returnValue: expect.arrayContaining([expect.objectContaining({ id: 0, balance_units: 2 })]),
		});
		expect(state?.events).toHaveLength(5);
		expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThan(30_000);
	});

	test('does not instrument generators or ignored files', () => {
		expect(
			transformSource('// @rasputin-ignore-file\nconst value = () => 1;', {
				filePath: resolve('app/src/ignored.ts'),
			}),
		).toBeUndefined();
		const generator = 'function* values() { yield 1; }';
		const skipped = transformSource(generator, { filePath: resolve('app/src/values.ts') });
		expect(skipped?.code).toBe(generator);
		expect(skipped?.delta.functions).toEqual([
			expect.objectContaining({
				name: 'values',
				instrumented: false,
				skipReason: 'unsupported_sync_generator',
			}),
		]);
	});

	test('keeps "use strict" and "use client" in the directive prologue', () => {
		const source = `"use client";\n"use strict";\nfunction leak() { return this; }\n`;
		const transformed = transformSource(source, {
			filePath: fixturePath('directives.js'),
		});
		expect(transformed?.code.startsWith('"use client";')).toBeTrue();
		expect(transformed?.code).toMatch(/^"use client";\s*"use strict";/);
		expect(transformed?.code.split('\n')).toHaveLength(source.split('\n').length);
		const leak = new Function(`${transformed?.code}; return leak;`)();
		if (typeof leak !== 'function') throw new Error('expected leak function');
		expect(leak()).toBeUndefined();
	});

	test('keeps a shebang and then a directive before the generated helper', () => {
		const source = `#!/usr/bin/env node\n"use strict";\nconst add = (a, b) => a + b;\n`;
		const transformed = transformSource(source, {
			filePath: fixturePath('shebang.js'),
		});
		expect(transformed?.code.startsWith('#!/usr/bin/env node\n')).toBeTrue();
		expect(transformed?.code).toMatch(/^#!\/usr\/bin\/env node\n"use strict";/);
		expect(transformed?.code).toContain('__rasputinRun__');
	});

	test('emits a rebound module dispatch cell instead of looking up the runtime on every call', () => {
		const transformed = transformSource('const add = (a, b) => a + b;', {
			filePath: fixturePath('dispatch.ts'),
		});
		expect(transformed?.code).toContain('modules:[]');
		expect(transformed?.code).toContain('if(n)n.bind(m)');
		expect(transformed?.code).not.toContain('n.run(p,i,a,c)');
	});

	test('uses a decorated method declaration instead of its decorator as the source location', () => {
		const transformed = transformSource(
			`class Example {\n\t@logged\n\tmethod(value: number) { return value; }\n}`,
			{ filePath: fixturePath('example.ts') },
		);

		const definition = definitionFromEncodedPlan(
			transformed?.delta.functions[0]?.plan ?? ['', '', null, null, null, null],
		);
		expect(definition).toMatchObject({
			name: 'method',
			source: expect.objectContaining({ line: 3, column: 2 }),
		});
	});

	test('records structured params, call sites, and simple param destructures', () => {
		const source = `
const fail = async ({ session, res, contextId }, dummyFunctions) => {
	const { activeOrganizationId } = session;
	const wallets = await CompanyWallets.findMany({ organizationId: activeOrganizationId });
	dummyFunctions();
	throw new Error(res + contextId + wallets);
};
`;
		const transformed = transformSource(source, {
			filePath: fixturePath('checkout.ts'),
		});
		expect(transformed).toBeDefined();

		const fail = transformed?.delta.functions.find((fn) => fn.name === 'fail');
		expect(fail?.params).toEqual([
			{
				kind: 'object',
				properties: [
					{ key: 'session', binding: { kind: 'identifier', name: 'session' } },
					{ key: 'res', binding: { kind: 'identifier', name: 'res' } },
					{ key: 'contextId', binding: { kind: 'identifier', name: 'contextId' } },
				],
			},
			{ kind: 'identifier', name: 'dummyFunctions' },
		]);

		const findMany = transformed?.delta.callSites.find(
			(site) => site.calleeText === 'CompanyWallets.findMany',
		);
		expect(findMany).toMatchObject({
			calleeName: 'findMany',
			resultBinding: 'wallets',
			argIdentifiers: [
				{
					index: 0,
					kind: 'object',
					properties: [{ key: 'organizationId', name: 'activeOrganizationId' }],
				},
			],
		});

		const dummyCall = transformed?.delta.callSites.find(
			(site) => site.calleeName === 'dummyFunctions',
		);
		expect(dummyCall).toMatchObject({
			calleeText: 'dummyFunctions',
			resultBinding: null,
		});

		expect(transformed?.delta.destructures).toEqual([
			expect.objectContaining({
				sourceParam: 'session',
				binding: {
					kind: 'object',
					properties: [
						{
							key: 'activeOrganizationId',
							binding: { kind: 'identifier', name: 'activeOrganizationId' },
						},
					],
				},
			}),
		]);
	});

	test('skipped async functions stay visible and do not steal nested call sites', () => {
		const source = `
async function evalBody(a){ eval('var a = 2'); return a }
async function withForAwait(items){ for await (const x of items) return x }
async function withAwaitUsing(){ await using x = { async [Symbol.asyncDispose](){} } }
async function* gen(){ yield 1 }
function leaf(x){ return x }
async function caller(){ return await leaf(1) }
`;
		const previous = process.env.RASPUTIN_DEBUG;
		const lines: string[] = [];
		const original = console.info;
		process.env.RASPUTIN_DEBUG = '1';
		console.info = (message?: unknown) => {
			if (typeof message === 'string') lines.push(message);
		};
		try {
			const transformed = transformSource(source, {
				filePath: fixturePath('skipped-async.ts'),
			});
			expect(transformed).toBeDefined();
			const byName = Object.fromEntries(
				(transformed?.delta.functions ?? []).map((fn) => [fn.name, fn]),
			);
			expect(byName.evalBody).toMatchObject({
				instrumented: false,
				skipReason: 'direct_eval',
			});
			expect(byName.withForAwait).toMatchObject({
				instrumented: false,
				skipReason: 'unsupported_for_await',
			});
			expect(byName.withAwaitUsing).toMatchObject({
				instrumented: false,
				skipReason: 'await_using',
			});
			expect(byName.gen).toMatchObject({
				instrumented: false,
				skipReason: 'unsupported_async_generator',
			});
			expect(byName.leaf?.instrumented).not.toBe(false);
			expect(byName.caller?.instrumented).not.toBe(false);
			expect(transformed?.code).toContain("async function evalBody(a){ eval('var a = 2');");
			expect(transformed?.code).toContain('async function withForAwait(items){ for await');
			expect(transformed?.code.includes('evalBody(a){;const')).toBe(false);
			expect(
				transformed?.delta.callSites.some(
					(site) => site.callerFunctionId === byName.evalBody?.functionId,
				),
			).toBe(false);
			expect(lines.some((line) => line.includes('evalBody') && line.includes('direct_eval'))).toBe(
				true,
			);
		} finally {
			console.info = original;
			if (previous === undefined) delete process.env.RASPUTIN_DEBUG;
			else process.env.RASPUTIN_DEBUG = previous;
		}
	});

	test('in-place async functions that rebind parameters stay instrumented', () => {
		const source = `
async function rebinds(opts){ var opts = opts || {}; return leaf(opts) }
async function host(){
  function arguments(){ return 1 }
  return arguments()
}
function leaf(x){ return x }
`;
		const transformed = transformSource(source, { filePath: fixturePath('nested-arguments.ts') });
		expect(transformed).toBeDefined();
		const byName = Object.fromEntries(
			(transformed?.delta.functions ?? []).map((fn) => [fn.name, fn]),
		);
		expect(byName.rebinds?.instrumented).not.toBe(false);
		expect(byName.host?.instrumented).not.toBe(false);
		expect(byName.arguments?.instrumented).not.toBe(false);
		expect(transformed?.code).toContain('async function rebinds(opts){;const');
		expect(transformed?.code).toContain('async function host(){;const');
		expect(transformed?.code).toContain('function arguments(){;const');
	});

	test('instruments supported awaits in place without an async shell', () => {
		const transformed = transformSource('async function later(){ await 0; return 1 }', {
			filePath: fixturePath('named-shell.ts'),
		});
		expect(transformed?.code).toContain('__rasputinH__.resume(await __rasputinH__.suspend(0))');
		expect(transformed?.code).not.toContain('__rasputinShell__');
		expect(transformed?.code).not.toContain('return await __rasputinH__.run');
	});
});
