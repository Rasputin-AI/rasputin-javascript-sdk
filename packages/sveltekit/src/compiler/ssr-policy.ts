import type { TransformFunctionDecision } from '@rasputin-ai/instrumentation';
import { isSvelteCompiledPath } from '@rasputin-ai/instrumentation';
import ts from 'typescript';
import { enclosingSvelteRuntimeMethod, svelteRuntimeMethod } from './svelte-generated';

const parameterNames = (node: ts.FunctionLikeDeclaration): string[] => {
	const names: string[] = [];
	for (const parameter of node.parameters) {
		if (ts.isIdentifier(parameter.name)) names.push(parameter.name.text);
	}
	return names;
};

const isLiteralExpression = (expression: ts.Expression): boolean => {
	if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return true;
	if (ts.isNumericLiteral(expression)) return true;
	if (
		expression.kind === ts.SyntaxKind.TrueKeyword ||
		expression.kind === ts.SyntaxKind.FalseKeyword ||
		expression.kind === ts.SyntaxKind.NullKeyword
	) {
		return true;
	}
	return (
		ts.isIdentifier(expression) && (expression.text === 'undefined' || expression.text === 'NaN')
	);
};

const isLiteralOnlyBody = (body: ts.ConciseBody): boolean => {
	if (ts.isBlock(body)) {
		if (body.statements.length === 0) return true;
		if (body.statements.length !== 1) return false;
		const statement = body.statements[0];
		if (!statement || !ts.isReturnStatement(statement)) return false;
		return !statement.expression || isLiteralExpression(statement.expression);
	}
	return isLiteralExpression(body);
};

const hasServerRuntimeImport = (source: string): boolean =>
	/\bfrom\s+['"]svelte\/internal\/server['"]/.test(source);

const hasClientRuntimeImport = (source: string): boolean =>
	/\bfrom\s+['"]svelte\/internal\/client['"]/.test(source);

const hasSsrComponentExport = (source: string): boolean =>
	/export\s+default\s+function\s+[A-Za-z_$][\w$]*\s*\(\s*\$\$renderer\b/.test(source);

const isRuneModulePath = (filePath: string): boolean => {
	const path = filePath.split('?')[0]?.replaceAll('\\', '/') ?? '';
	return path.endsWith('.svelte.ts') || path.endsWith('.svelte.js');
};

export const recognizeSvelteSsrModule = (source: string, filePath: string): boolean => {
	if (!isSvelteCompiledPath(filePath)) return false;
	if (source.includes('create_ssr_component')) return false;
	if (hasClientRuntimeImport(source)) return false;
	if (!hasServerRuntimeImport(source)) return false;
	if (/export\s+default\s+async\s+function\b/.test(source)) return false;
	if (hasSsrComponentExport(source)) return true;
	return isRuneModulePath(filePath);
};

export const decideSvelteSsrFunction = (input: {
	node: ts.FunctionLikeDeclaration & { body: ts.ConciseBody };
	sourceFile: ts.SourceFile;
	filePath: string;
	name: string;
}): TransformFunctionDecision => {
	if (!isSvelteCompiledPath(input.filePath)) return 'instrument';
	const names = parameterNames(input.node);
	if (names[0] === '$$renderer') return 'skip';
	if (/^\$[A-Za-z]/.test(input.name)) return 'skip';
	if (ts.isGetAccessorDeclaration(input.node) || ts.isSetAccessorDeclaration(input.node)) {
		return 'skip';
	}
	const runtimeMethod = svelteRuntimeMethod(input.node);
	if (runtimeMethod === 'derived') {
		return isLiteralOnlyBody(input.node.body) ? 'skip' : 'instrument';
	}
	if (runtimeMethod || enclosingSvelteRuntimeMethod(input.node)) return 'skip';
	return 'instrument';
};
