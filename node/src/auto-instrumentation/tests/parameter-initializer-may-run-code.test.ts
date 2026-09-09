import { describe, expect, test } from 'bun:test';
import ts from 'typescript';
import { functionHasPreBodyParameterEvaluation } from '../parameter-initializer-may-run-code';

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
	return fn;
};

describe('functionHasPreBodyParameterEvaluation', () => {
	test('ignores functions without initializers and literal-only defaults', () => {
		expect(functionHasPreBodyParameterEvaluation(parseFn('function f(x){ return x }'))).toBe(false);
		expect(functionHasPreBodyParameterEvaluation(parseFn('function f(x = 1){ return x }'))).toBe(
			false,
		);
		expect(functionHasPreBodyParameterEvaluation(parseFn("function f(x = 'x'){ return x }"))).toBe(
			false,
		);
		expect(functionHasPreBodyParameterEvaluation(parseFn('function f(x = null){ return x }'))).toBe(
			false,
		);
		expect(
			functionHasPreBodyParameterEvaluation(parseFn('function f(x = undefined){ return x }')),
		).toBe(false);
		expect(functionHasPreBodyParameterEvaluation(parseFn('function f(x = true){ return x }'))).toBe(
			false,
		);
		expect(functionHasPreBodyParameterEvaluation(parseFn('function f(x = -1){ return x }'))).toBe(
			false,
		);
		expect(functionHasPreBodyParameterEvaluation(parseFn('function f({ x }){ return x }'))).toBe(
			false,
		);
	});

	test('marks initializers that may execute application code', () => {
		expect(
			functionHasPreBodyParameterEvaluation(parseFn('function f(x = call()){ return x }')),
		).toBe(true);
		expect(
			functionHasPreBodyParameterEvaluation(parseFn('function f(x = obj.value){ return x }')),
		).toBe(true);
		expect(
			functionHasPreBodyParameterEvaluation(parseFn('function f(x = new Thing()){ return x }')),
		).toBe(true);
		expect(
			functionHasPreBodyParameterEvaluation(
				parseFn('function f({ x } = makeObject()){ return x }'),
			),
		).toBe(true);
		expect(
			functionHasPreBodyParameterEvaluation(parseFn('function f(x = 1, y = x){ return y }')),
		).toBe(true);
		expect(
			functionHasPreBodyParameterEvaluation(
				parseFn('function f(a = inner(), b = inner()){ return a }'),
			),
		).toBe(true);
	});
});
