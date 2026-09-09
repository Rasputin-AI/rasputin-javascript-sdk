import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import ts from 'typescript';
import {
	decideAsyncInstrumentation,
	unexpectedSuspensionSyntaxKindNames,
} from '../suspension-whitelist';
import { transformSource } from '../transform-source';

const parseFn = (source: string) => {
	const file = ts.createSourceFile(
		'probe.ts',
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const fn = file.statements.find((statement) => ts.isFunctionDeclaration(statement));
	if (!fn || !ts.isFunctionDeclaration(fn)) throw new Error('missing function');
	return { file, fn };
};

describe('async suspension whitelist', () => {
	test('TypeScript cannot add an Await/Yield/Using kind without a failing guard', () => {
		expect(unexpectedSuspensionSyntaxKindNames()).toEqual([]);
	});

	test('classifies Phase-1 categories', () => {
		const none = parseFn('async function f(){ return 1 }');
		expect(decideAsyncInstrumentation(none.fn, none.file)).toEqual({ action: 'inline' });
		const awaiting = parseFn('async function f(){ return await 1 }');
		expect(decideAsyncInstrumentation(awaiting.fn, awaiting.file)).toEqual({
			action: 'suspend_resume',
		});
		const awaitedConst = parseFn(
			'async function f(session){ const { id } = session; const wallets = await Promise.resolve(id); return wallets }',
		);
		expect(decideAsyncInstrumentation(awaitedConst.fn, awaitedConst.file)).toEqual({
			action: 'suspend_resume',
		});
		const awaitUsing = parseFn(
			'async function f(){ await using x = { async [Symbol.asyncDispose](){} } }',
		);
		expect(decideAsyncInstrumentation(awaitUsing.fn, awaitUsing.file)).toEqual({
			action: 'skip',
			reason: 'await_using',
		});
		const forAwait = parseFn('async function f(items){ for await (const x of items) return x }');
		expect(decideAsyncInstrumentation(forAwait.fn, forAwait.file)).toEqual({
			action: 'skip',
			reason: 'unsupported_for_await',
		});
		const evalFn = parseFn('async function f(){ eval("1"); return 1 }');
		expect(decideAsyncInstrumentation(evalFn.fn, evalFn.file)).toEqual({
			action: 'skip',
			reason: 'direct_eval',
		});
	});

	test('transform records skip reasons for unsupported suspension forms', () => {
		const transformed = transformSource(
			`
async function none(){ return 1 }
async function awaited(){ return await 1 }
async function loop(items){ for await (const x of items) return x }
async function* gen(){ yield await 1 }
`,
			{ filePath: resolve('node/src/auto-instrumentation/tests/fixtures/whitelist.ts') },
		);
		const byName = Object.fromEntries(
			(transformed?.delta.functions ?? []).map((fn) => [fn.name, fn]),
		);
		expect(byName.none?.instrumented).not.toBe(false);
		expect(byName.awaited?.instrumented).not.toBe(false);
		expect(byName.loop).toMatchObject({ instrumented: false, skipReason: 'unsupported_for_await' });
		expect(byName.gen).toMatchObject({
			instrumented: false,
			skipReason: 'unsupported_async_generator',
		});
	});
});
