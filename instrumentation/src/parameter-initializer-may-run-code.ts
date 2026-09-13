/**
 * Detects default-parameter initializers that can run application code
 * before the instrumented body. Those functions need pre-body evaluation
 * marked on the plan so parentage stays correct.
 */
import ts from 'typescript';

const unwrap = (expression: ts.Expression): ts.Expression => {
	let current = expression;
	while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current)) {
		current = current.expression;
	}
	return current;
};

const isSafeLiteralInitializer = (expression: ts.Expression): boolean => {
	const current = unwrap(expression);
	if (
		ts.isNumericLiteral(current) ||
		ts.isStringLiteral(current) ||
		ts.isNoSubstitutionTemplateLiteral(current) ||
		ts.isBigIntLiteral(current)
	) {
		return true;
	}
	if (
		current.kind === ts.SyntaxKind.TrueKeyword ||
		current.kind === ts.SyntaxKind.FalseKeyword ||
		current.kind === ts.SyntaxKind.NullKeyword
	) {
		return true;
	}
	if (ts.isIdentifier(current) && current.text === 'undefined') return true;
	if (
		ts.isPrefixUnaryExpression(current) &&
		(current.operator === ts.SyntaxKind.PlusToken || current.operator === ts.SyntaxKind.MinusToken)
	) {
		return ts.isNumericLiteral(unwrap(current.operand));
	}
	return false;
};

export const functionHasPreBodyParameterEvaluation = (node: ts.SignatureDeclaration): boolean => {
	for (const parameter of node.parameters) {
		if (ts.isIdentifier(parameter.name) && parameter.name.text === 'this') continue;
		if (!parameter.initializer) continue;
		if (!isSafeLiteralInitializer(parameter.initializer)) return true;
	}
	return false;
};
