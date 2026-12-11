/**
 * After rewriting a file, strip Rasputin nodes and compare the remaining tree
 * to the original. A mismatch means the transform changed customer structure
 * and the original source must be used instead.
 */
import ts from 'typescript';

const RASPUTIN_IDENT = /^__rasputin/;

const scriptKindFor = (filePath: string): ts.ScriptKind => {
	if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
	if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
	if (/\.[cm]?ts$/i.test(filePath)) return ts.ScriptKind.TS;
	return ts.ScriptKind.JS;
};

const parse = (filePath: string, source: string): ts.SourceFile =>
	ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));

const isRasputinName = (name: string): boolean => RASPUTIN_IDENT.test(name);

const identText = (node: ts.Node): string | undefined => {
	if (ts.isIdentifier(node)) return node.text;
	if (ts.isPrivateIdentifier(node)) return node.text;
	return undefined;
};

const calleeName = (expression: ts.Expression): string | undefined => {
	if (ts.isIdentifier(expression)) return expression.text;
	if (ts.isPropertyAccessExpression(expression)) {
		let target = expression.expression;

		// The module runtime is fetched through a call: `__rasputinRun__().enter(...)`.
		if (ts.isCallExpression(target) && target.arguments.length === 0) {
			target = target.expression;
		}

		const object = identText(target);
		const property = identText(expression.name);
		if (object && isRasputinName(object) && property) return `${object}.${property}`;
	}
	return undefined;
};

const isRasputinCall = (
	node: ts.Node,
	methods?: ReadonlySet<string>,
): node is ts.CallExpression => {
	if (!ts.isCallExpression(node)) return false;
	const name = calleeName(node.expression);
	if (!name) return false;
	if (isRasputinName(name)) return !methods || methods.has(name.split('.')[1] ?? '');
	return false;
};

const unwrapCall = (node: ts.Node): ts.Node => {
	let current = node;
	while (isRasputinCall(current) && current.arguments.length === 1 && current.arguments[0]) {
		current = current.arguments[0];
		if (ts.isParenthesizedExpression(current)) current = current.expression;
	}
	if (ts.isParenthesizedExpression(current)) return current.expression;
	return current;
};

const isRasputinStatement = (node: ts.Node): boolean => {
	if (ts.isEmptyStatement(node)) return true;

	if (ts.isFunctionDeclaration(node)) {
		return node.name !== undefined && isRasputinName(node.name.text);
	}

	if (ts.isVariableStatement(node)) {
		return node.declarationList.declarations.every((declaration) => {
			const name = identText(declaration.name);
			return Boolean(name && isRasputinName(name));
		});
	}
	if (ts.isExpressionStatement(node)) {
		if (!isRasputinCall(node.expression)) return false;
		const unwrapped = unwrapCall(node.expression);
		return unwrapped === node.expression;
	}
	return false;
};

const isRasputinTryWrapper = (node: ts.TryStatement): boolean => {
	const catchClause = node.catchClause;
	if (!catchClause || !node.finallyBlock) return false;
	const catchCalls = catchClause.block.statements.filter(
		(statement) => !isRasputinStatement(statement),
	);
	const leftover = catchCalls[0];
	const leftoverThrow =
		catchCalls.length === 1 &&
		leftover !== undefined &&
		ts.isThrowStatement(leftover) &&
		ts.isIdentifier(leftover.expression) &&
		isRasputinName(leftover.expression.text);
	if (!leftoverThrow && catchCalls.length > 0) return false;
	return node.finallyBlock.statements.every((statement) => isRasputinStatement(statement));
};

const flattenStatements = (statements: readonly ts.Statement[]): ts.Statement[] => {
	const flattened: ts.Statement[] = [];
	for (const statement of statements) {
		if (isRasputinStatement(statement)) continue;
		if (ts.isTryStatement(statement) && isRasputinTryWrapper(statement)) {
			flattened.push(...flattenStatements(statement.tryBlock.statements));
			continue;
		}
		flattened.push(statement);
	}
	return flattened;
};

const extra = (node: ts.Node): string => {
	if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
		return isRasputinName(node.text) ? '' : node.text;
	}
	if (
		ts.isStringLiteral(node) ||
		ts.isNumericLiteral(node) ||
		ts.isNoSubstitutionTemplateLiteral(node)
	) {
		return node.text;
	}
	if (ts.isToken(node) && !ts.isIdentifier(node)) return ts.SyntaxKind[node.kind] ?? '';
	return '';
};

const signatureOf = (node: ts.Node): string => {
	const unwrapped = unwrapCall(node);
	if (unwrapped !== node) return signatureOf(unwrapped);

	if (ts.isEmptyStatement(unwrapped) || isRasputinStatement(unwrapped)) return '';

	if (ts.isTryStatement(unwrapped) && isRasputinTryWrapper(unwrapped)) {
		return flattenStatements(unwrapped.tryBlock.statements)
			.map(signatureOf)
			.filter(Boolean)
			.join('');
	}

	if (ts.isBlock(unwrapped)) {
		const statements = flattenStatements(unwrapped.statements);
		return `Block[${statements.map(signatureOf).filter(Boolean).join(',')}]`;
	}

	if (ts.isCatchClause(unwrapped)) {
		const statements = flattenStatements(unwrapped.block.statements);
		const variable = unwrapped.variableDeclaration
			? signatureOf(unwrapped.variableDeclaration)
			: '';
		return `Catch${variable}[${statements.map(signatureOf).filter(Boolean).join(',')}]`;
	}

	if (ts.isArrowFunction(unwrapped) && ts.isBlock(unwrapped.body)) {
		const statements = flattenStatements(unwrapped.body.statements);
		const only = statements[0];
		if (statements.length === 1 && only && ts.isReturnStatement(only) && only.expression) {
			const expression = only.expression;
			const parts: string[] = [];
			ts.forEachChild(unwrapped, (child) => {
				if (child === unwrapped.body) {
					const part = signatureOf(expression);
					if (part) parts.push(part);
					return;
				}
				const part = signatureOf(child);
				if (part) parts.push(part);
			});
			return `ArrowFunction[${parts.join(',')}]`;
		}
	}

	const parts: string[] = [];
	ts.forEachChild(unwrapped, (child) => {
		const part = signatureOf(child);
		if (part) parts.push(part);
	});
	const kind = ts.SyntaxKind[unwrapped.kind] ?? 'Node';
	const label = extra(unwrapped);
	return `${kind}${label}[${parts.join(',')}]`;
};

export const instrumentationTreesAreIsomorphic = (
	filePath: string,
	original: string,
	transformed: string,
): boolean => {
	// Use the original path for both trees so `.ts` generics are not parsed as JSX.
	return signatureOf(parse(filePath, original)) === signatureOf(parse(filePath, transformed));
};
