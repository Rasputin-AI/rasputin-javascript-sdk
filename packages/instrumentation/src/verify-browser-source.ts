/**
 * Final-source safety check for browser instrumentation.
 *
 * Parses the shipped text and refuses half-transformed output. Node's
 * isomorphism / engine-parse checks live alongside, not inside, this file.
 */
import ts from 'typescript';
import { parseSource } from './parse-source';
import { transformedSourceIsInvalid } from './verify-transformed-source';

const RASPUTIN_IDENT = /^__rasputin/;

const BROWSER_GLOBALS = new Set([
	'__rasputinO',
	'__rasputinK',
	'__rasputinR',
	'__rasputinL',
	'__rasputinT',
	'__rasputinD',
	'__rasputinReg',
	'__rasputinM',
	'__rasputinA',
	'__rasputinP',
	'__rasputinN',
]);

const isRasputinName = (name: string): boolean => RASPUTIN_IDENT.test(name);

const identText = (node: ts.Node): string | undefined => {
	if (ts.isIdentifier(node)) return node.text;
	if (ts.isPrivateIdentifier(node)) return node.text;
	return undefined;
};

const calleeName = (expression: ts.Expression): string | undefined => {
	if (ts.isIdentifier(expression)) return expression.text;
	if (ts.isPropertyAccessExpression(expression)) {
		const object = identText(expression.expression);
		const property = identText(expression.name);
		if (object && isRasputinName(object) && property) return `${object}.${property}`;
		if (object === 'globalThis' && property && BROWSER_GLOBALS.has(property)) return property;
	}
	return undefined;
};

const isRasputinCall = (node: ts.Node): node is ts.CallExpression => {
	if (!ts.isCallExpression(node)) return false;
	const name = calleeName(node.expression);
	return Boolean(name && (isRasputinName(name) || BROWSER_GLOBALS.has(name)));
};

const isRasputinAssignment = (node: ts.Expression): boolean => {
	if (!ts.isBinaryExpression(node)) return false;
	const operator = node.operatorToken.kind;
	if (
		operator !== ts.SyntaxKind.EqualsToken &&
		operator !== ts.SyntaxKind.QuestionQuestionEqualsToken
	) {
		return false;
	}
	if (ts.isPropertyAccessExpression(node.left)) {
		const object = identText(node.left.expression);
		const property = identText(node.left.name);
		return object === 'globalThis' && property !== undefined && BROWSER_GLOBALS.has(property);
	}
	const name = identText(node.left);
	return Boolean(name && isRasputinName(name));
};

const isRasputinOnlyInitializer = (expression: ts.Expression | undefined): boolean => {
	if (!expression) return true;
	const unwrapped = unwrapCall(expression);
	if (unwrapped !== expression) {
		return ts.isExpression(unwrapped) ? isRasputinOnlyInitializer(unwrapped) : false;
	}
	return isRasputinCall(expression);
};

const jsonAwaitSlot = (node: ts.BinaryExpression): ts.Expression | undefined => {
	if (node.operatorToken.kind !== ts.SyntaxKind.CommaToken) return undefined;
	const assigned = node.left;
	if (
		!ts.isBinaryExpression(assigned) ||
		assigned.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
		!ts.isIdentifier(assigned.left) ||
		!isRasputinName(assigned.left.text) ||
		!ts.isObjectLiteralExpression(assigned.right)
	) {
		return undefined;
	}
	const property = assigned.right.properties[0];
	if (
		!property ||
		!ts.isPropertyAssignment(property) ||
		!ts.isIdentifier(property.name) ||
		property.name.text !== 'p'
	) {
		return undefined;
	}
	if (
		!ts.isPropertyAccessExpression(node.right) ||
		!ts.isIdentifier(node.right.expression) ||
		!isRasputinName(node.right.expression.text) ||
		node.right.name.text !== 'p'
	) {
		return undefined;
	}
	return property.initializer;
};

const peelParens = (node: ts.Expression): ts.Expression => {
	let current = node;
	while (ts.isParenthesizedExpression(current)) current = current.expression;
	return current;
};

const jsonMethodCall = (node: ts.CallExpression): ts.CallExpression | undefined => {
	const receiver = node.arguments[0];
	const fn = node.arguments[1];
	if (!receiver || !fn) return undefined;
	const args = node.arguments.slice(2);
	if (!ts.isPropertyAccessExpression(fn)) return undefined;
	return ts.factory.createCallExpression(
		ts.factory.createPropertyAccessExpression(receiver, fn.name),
		undefined,
		args,
	);
};

const unwrapAdoptIife = (node: ts.CallExpression): ts.CallExpression | undefined => {
	if (node.arguments.length !== 1) return undefined;
	const adopted = node.arguments[0];
	if (!adopted) return undefined;
	const callee = peelParens(node.expression);
	if (!ts.isArrowFunction(callee) || callee.parameters.length !== 1 || ts.isBlock(callee.body)) {
		return undefined;
	}
	const param = callee.parameters[0];
	if (!param || !ts.isIdentifier(param.name) || param.dotDotDotToken || param.initializer) {
		return undefined;
	}
	const body = peelParens(callee.body);
	if (ts.isCallExpression(body) && calleeName(body.expression) === '__rasputinP') {
		const invoked = body.arguments[0];
		if (
			invoked &&
			ts.isCallExpression(invoked) &&
			ts.isIdentifier(invoked.expression) &&
			invoked.expression.text === param.name.text
		) {
			return ts.factory.createCallExpression(adopted, undefined, invoked.arguments);
		}
		return undefined;
	}
	if (!ts.isCallExpression(body) || body.arguments.length !== 1) return undefined;
	const methodLookup = body.arguments[0];
	if (!methodLookup) return undefined;
	const inner = peelParens(body.expression);
	if (!ts.isArrowFunction(inner) || inner.parameters.length !== 1 || ts.isBlock(inner.body)) {
		return undefined;
	}
	const fnParam = inner.parameters[0];
	if (!fnParam || !ts.isIdentifier(fnParam.name) || fnParam.dotDotDotToken || fnParam.initializer) {
		return undefined;
	}
	const innerBody = peelParens(inner.body);
	if (!ts.isCallExpression(innerBody) || calleeName(innerBody.expression) !== '__rasputinP') {
		return undefined;
	}
	const applied = innerBody.arguments[0];
	if (!applied || !ts.isCallExpression(applied)) return undefined;
	const applyCallee = peelParens(applied.expression);
	if (
		!ts.isPropertyAccessExpression(applyCallee) ||
		applyCallee.name.text !== 'apply' ||
		!ts.isIdentifier(applyCallee.expression) ||
		applyCallee.expression.text !== 'Reflect'
	) {
		return undefined;
	}
	const appliedFn = applied.arguments[0];
	const thisArg = applied.arguments[1];
	const argsArg = applied.arguments[2];
	if (!appliedFn || !ts.isIdentifier(appliedFn) || appliedFn.text !== fnParam.name.text) {
		return undefined;
	}
	if (!thisArg || !ts.isIdentifier(thisArg) || thisArg.text !== param.name.text) return undefined;
	if (!argsArg || !ts.isArrayLiteralExpression(argsArg)) return undefined;
	if (
		!ts.isPropertyAccessExpression(methodLookup) ||
		!ts.isIdentifier(methodLookup.expression) ||
		methodLookup.expression.text !== param.name.text ||
		ts.isPrivateIdentifier(methodLookup.name)
	) {
		return undefined;
	}
	return ts.factory.createCallExpression(
		ts.factory.createPropertyAccessExpression(adopted, methodLookup.name),
		undefined,
		[...argsArg.elements],
	);
};

const unwrapProducerIife = (node: ts.CallExpression): ts.CallExpression | undefined => {
	if (node.arguments.length !== 1) return undefined;
	const receiver = node.arguments[0];
	if (!receiver) return undefined;
	const callee = peelParens(node.expression);
	if (!ts.isArrowFunction(callee) || callee.parameters.length !== 1 || ts.isBlock(callee.body)) {
		return undefined;
	}
	const param = callee.parameters[0];
	if (!param || !ts.isIdentifier(param.name) || param.dotDotDotToken || param.initializer) {
		return undefined;
	}
	const body = peelParens(callee.body);
	if (!ts.isCallExpression(body) || !isRasputinCall(body)) return undefined;
	if (calleeName(body.expression) !== '__rasputinM') return undefined;
	const bound = body.arguments[0];
	const fn = body.arguments[1];
	if (!bound || !fn || !ts.isIdentifier(bound) || bound.text !== param.name.text) return undefined;
	if (!ts.isPropertyAccessExpression(fn)) return undefined;
	if (!ts.isIdentifier(fn.expression) || fn.expression.text !== param.name.text) return undefined;
	return ts.factory.createCallExpression(
		ts.factory.createPropertyAccessExpression(receiver, fn.name),
		undefined,
		body.arguments.slice(2),
	);
};

const unwrapCall = (node: ts.Node): ts.Node => {
	let current = node;
	while (true) {
		if (ts.isParenthesizedExpression(current)) {
			current = current.expression;
			continue;
		}
		if (ts.isBinaryExpression(current)) {
			const slot = jsonAwaitSlot(current);
			if (slot) {
				current = slot;
				continue;
			}
		}
		if (ts.isConditionalExpression(current) && isRasputinName(identText(current.condition) ?? '')) {
			current = current.whenTrue;
			continue;
		}
		if (ts.isCallExpression(current)) {
			const adopted = unwrapAdoptIife(current);
			if (adopted) {
				current = adopted;
				continue;
			}
			const producer = unwrapProducerIife(current);
			if (producer) {
				current = producer;
				continue;
			}
		}
		if (ts.isCallExpression(current) && isRasputinCall(current)) {
			const name = calleeName(current.expression);
			if (
				(name === '__rasputinO' || name === '__rasputinL') &&
				current.arguments.length >= 2 &&
				current.arguments[1]
			) {
				current = current.arguments[1];
				continue;
			}
			if ((name === '__rasputinA' || name === '__rasputinP') && current.arguments[0]) {
				current = current.arguments[0];
				continue;
			}
			if (name === '__rasputinK' && current.arguments[0]) {
				current = current.arguments[0];
				continue;
			}
			if (name === '__rasputinM') {
				const reconstructed = jsonMethodCall(current);
				if (reconstructed) {
					current = reconstructed;
					continue;
				}
			}
			if (
				current.arguments.length === 1 &&
				current.arguments[0] &&
				name &&
				(name.endsWith('.leave') || name.endsWith('.suspend') || name.endsWith('.resume'))
			) {
				current = current.arguments[0];
				continue;
			}
		}
		break;
	}
	return current;
};

const isRasputinIf = (node: ts.IfStatement): boolean => {
	if (node.elseStatement) return false;
	const condition = node.expression;
	const negated =
		ts.isPrefixUnaryExpression(condition) &&
		condition.operator === ts.SyntaxKind.ExclamationToken &&
		isRasputinName(identText(condition.operand) ?? '');
	if (!negated) return false;
	const then = node.thenStatement;
	if (ts.isExpressionStatement(then) && isRasputinCall(then.expression)) return true;
	return ts.isBlock(then) && then.statements.every((statement) => isRasputinStatement(statement));
};

const isRasputinStatement = (node: ts.Node): boolean => {
	if (ts.isEmptyStatement(node)) return true;
	if (ts.isVariableStatement(node)) {
		return node.declarationList.declarations.every((declaration) => {
			const name = identText(declaration.name);
			return Boolean(name && isRasputinName(name));
		});
	}
	if (ts.isExpressionStatement(node)) {
		if (isRasputinAssignment(node.expression)) return true;
		if (!isRasputinCall(node.expression)) return false;
		return unwrapCall(node.expression) === node.expression;
	}
	if (ts.isIfStatement(node)) return isRasputinIf(node);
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
		ts.isIdentifier(leftover.expression);
	if (!leftoverThrow && catchCalls.length > 0) return false;
	return node.finallyBlock.statements.every((statement) => isRasputinStatement(statement));
};

const customerTempInit = (
	statement: ts.Statement,
): { name: string; init: ts.Expression } | undefined => {
	if (!ts.isVariableStatement(statement)) return undefined;
	for (const declaration of statement.declarationList.declarations) {
		const name = identText(declaration.name);
		if (!name || !isRasputinName(name) || !declaration.initializer) continue;
		if (isRasputinOnlyInitializer(declaration.initializer)) continue;
		return { name, init: declaration.initializer };
	}
	return undefined;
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

const isRememberIife = (
	node: ts.Node,
):
	| {
			object: ts.Expression;
			temps: Map<string, ts.Expression>;
	  }
	| undefined => {
	if (!ts.isCallExpression(node) || node.arguments.length > 0) return undefined;
	let callee: ts.Expression = node.expression;
	if (ts.isParenthesizedExpression(callee)) callee = callee.expression;
	if (!ts.isArrowFunction(callee) || callee.parameters.length > 0 || !ts.isBlock(callee.body)) {
		return undefined;
	}
	const statements = callee.body.statements;
	const last = statements.at(-1);
	if (!last || !ts.isReturnStatement(last) || !last.expression) return undefined;
	let returned = last.expression;
	while (ts.isParenthesizedExpression(returned)) returned = returned.expression;
	if (!ts.isCallExpression(returned)) return undefined;
	const name = calleeName(returned.expression);
	if (name !== '__rasputinK') return undefined;
	const objectArg = returned.arguments[0];
	if (!objectArg || !ts.isIdentifier(objectArg)) return undefined;
	const temps = new Map<string, ts.Expression>();
	for (const statement of statements.slice(0, -1)) {
		if (!ts.isVariableStatement(statement)) return undefined;
		for (const declaration of statement.declarationList.declarations) {
			if (!ts.isIdentifier(declaration.name) || !declaration.initializer) return undefined;
			temps.set(declaration.name.text, declaration.initializer);
		}
	}
	const object = temps.get(objectArg.text);
	if (!object) return undefined;
	return { object, temps };
};

const resolveRememberTemp = (
	expression: ts.Expression,
	temps: Map<string, ts.Expression>,
	seen: Set<string>,
): ts.Expression => {
	let current = expression;
	while (
		ts.isParenthesizedExpression(current) ||
		ts.isNonNullExpression(current) ||
		ts.isAsExpression(current) ||
		ts.isTypeAssertionExpression(current) ||
		ts.isSatisfiesExpression(current)
	) {
		current = current.expression;
	}
	if (ts.isIdentifier(current) && temps.has(current.text) && !seen.has(current.text)) {
		const next = temps.get(current.text);
		if (!next) return current;
		seen.add(current.text);
		return resolveRememberTemp(next, temps, seen);
	}
	return current;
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

const signatureOfSubstituted = (node: ts.Node, temps: Map<string, ts.Expression>): string => {
	const remembered = isRememberIife(node);
	if (remembered) return signatureOfSubstituted(remembered.object, remembered.temps);
	if (ts.isObjectLiteralExpression(node)) {
		const parts = node.properties.map((property) => {
			if (ts.isShorthandPropertyAssignment(property)) return signatureOf(property);
			if (!ts.isPropertyAssignment(property)) return signatureOf(property);
			const init = resolveRememberTemp(property.initializer, temps, new Set());
			if (
				ts.isIdentifier(property.name) &&
				ts.isIdentifier(init) &&
				property.name.text === init.text
			) {
				return signatureOf(ts.factory.createShorthandPropertyAssignment(property.name));
			}
			if (ts.isComputedPropertyName(property.name)) {
				const key = resolveRememberTemp(property.name.expression, temps, new Set());
				return `PropertyAssignment[ComputedPropertyName[${signatureOfSubstituted(key, temps)}],${signatureOfSubstituted(init, temps)}]`;
			}
			return `PropertyAssignment[${signatureOf(property.name)},${signatureOfSubstituted(init, temps)}]`;
		});
		return `ObjectLiteralExpression[${parts.join(',')}]`;
	}
	if (ts.isArrayLiteralExpression(node)) {
		const parts = node.elements.map((element) =>
			signatureOfSubstituted(resolveRememberTemp(element, temps, new Set()), temps),
		);
		return `ArrayLiteralExpression[${parts.join(',')}]`;
	}
	return signatureOf(node);
};

const signatureOfRememberedLiteral = (node: ts.Node): string | undefined => {
	const parsed = isRememberIife(node);
	if (!parsed) return undefined;
	return signatureOfSubstituted(parsed.object, parsed.temps);
};

const signatureOf = (node: ts.Node): string => {
	const unwrapped = unwrapCall(node);
	if (unwrapped !== node) return signatureOf(unwrapped);
	const remembered = signatureOfRememberedLiteral(unwrapped);
	if (remembered !== undefined) return remembered;
	if (
		ts.isPropertyAssignment(unwrapped) &&
		ts.isIdentifier(unwrapped.name) &&
		ts.isIdentifier(unwrapped.initializer) &&
		unwrapped.name.text === unwrapped.initializer.text
	) {
		return signatureOf(ts.factory.createShorthandPropertyAssignment(unwrapped.name));
	}
	if (ts.isEmptyStatement(unwrapped) || isRasputinStatement(unwrapped)) return '';
	if (ts.isTryStatement(unwrapped) && isRasputinTryWrapper(unwrapped)) {
		return flattenStatements(unwrapped.tryBlock.statements)
			.map(signatureOf)
			.filter(Boolean)
			.join('');
	}
	if (ts.isCatchClause(unwrapped)) {
		const statements = flattenStatements(unwrapped.block.statements);
		const variable = unwrapped.variableDeclaration
			? signatureOf(unwrapped.variableDeclaration)
			: '';
		return `Catch${variable}[${statements.map(signatureOf).filter(Boolean).join(',')}]`;
	}
	if (ts.isBlock(unwrapped)) {
		const statements = flattenStatements(unwrapped.statements);
		return `Block[${statements.map(signatureOf).filter(Boolean).join(',')}]`;
	}
	if (ts.isArrowFunction(unwrapped) && ts.isBlock(unwrapped.body)) {
		const raw = unwrapped.body.statements;
		const tryWrap = raw.length === 1 && raw[0] && ts.isTryStatement(raw[0]) ? raw[0] : undefined;
		const inner = tryWrap && isRasputinTryWrapper(tryWrap) ? tryWrap.tryBlock.statements : raw;
		const temp = inner[0] ? customerTempInit(inner[0]) : undefined;
		const returned = inner[1];
		if (
			temp &&
			returned &&
			ts.isReturnStatement(returned) &&
			returned.expression &&
			inner.length === 2
		) {
			const value = unwrapCall(returned.expression);
			if (ts.isIdentifier(value) && value.text === temp.name) {
				const parts: string[] = [];
				ts.forEachChild(unwrapped, (child) => {
					if (child === unwrapped.body) {
						const part = signatureOf(temp.init);
						if (part) parts.push(part);
						return;
					}
					const part = signatureOf(child);
					if (part) parts.push(part);
				});
				return `ArrowFunction[${parts.join(',')}]`;
			}
		}
		const statements = flattenStatements(unwrapped.body.statements);
		const only = statements[0];
		const onlyExpression = only && ts.isReturnStatement(only) ? only.expression : undefined;
		if (statements.length === 1 && onlyExpression) {
			const parts: string[] = [];
			ts.forEachChild(unwrapped, (child) => {
				if (child === unwrapped.body) {
					const part = signatureOf(onlyExpression);
					if (part) parts.push(part);
					return;
				}
				const part = signatureOf(child);
				if (part) parts.push(part);
			});
			return `ArrowFunction[${parts.join(',')}]`;
		}
	}
	if (ts.isReturnStatement(unwrapped)) {
		if (!unwrapped.expression) return 'ReturnStatement[]';
		const expression = unwrapCall(unwrapped.expression);
		if (ts.isVoidExpression(expression) && isRasputinCall(expression.expression)) {
			return 'ReturnStatement[]';
		}
		return `Return[${signatureOf(unwrapped.expression)}]`;
	}
	const parts: string[] = [];
	ts.forEachChild(unwrapped, (child) => {
		const part = signatureOf(child);
		if (part) parts.push(part);
	});
	const kind = ts.SyntaxKind[unwrapped.kind] ?? 'Node';
	return `${kind}${extra(unwrapped)}[${parts.join(',')}]`;
};

export const browserInstrumentationIsSafe = (
	filePath: string,
	original: string,
	transformed: string,
): boolean => {
	if (transformedSourceIsInvalid(filePath, transformed)) return false;
	try {
		parseSource(transformed, filePath);
	} catch {
		return false;
	}
	return (
		signatureOf(parseSource(original, filePath)) === signatureOf(parseSource(transformed, filePath))
	);
};
