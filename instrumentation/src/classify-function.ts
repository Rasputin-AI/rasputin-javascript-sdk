/**
 * Assigns a capture class to each discovered function.
 *
 * Decides full / structure / skip / reactive-sparse from the original AST,
 * including recognized Svelte compiled shapes. It does not emit runtime calls.
 */
import { resolve } from 'node:path';
import { encodeFunctionPlan } from '@rasputin-ai/recorder';
import ts from 'typescript';
import { mappedLocation } from './collect-instrumentation-delta';
import { parseSource, peel } from './parse-source';
import { enclosingSvelteRuntimeMethod, svelteRuntimeMethod } from './svelte-generated';
import { isSvelteCompiledPath } from './svelte-module-path';
import type { SourceLocationMapper } from './transform-source';

export type CaptureClass = 'full' | 'structure' | 'skip' | 'reactive-sparse';

export type FunctionClassification = {
	functionId: string;
	name: string;
	captureClass: CaptureClass;
	captureReason: string;
	line: number;
	column: number;
	filePath: string;
	start: number;
	end: number;
	bodyStart: number;
	bodyEnd: number;
	reactiveKind?: 'derived' | 'effect' | 'effect.pre';
};

type SupportedFunction =
	| ts.FunctionDeclaration
	| ts.FunctionExpression
	| ts.ArrowFunction
	| ts.MethodDeclaration
	| ts.GetAccessorDeclaration
	| ts.SetAccessorDeclaration;

type CollectableFunction = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

const ALLOWED_STATIC_CALLS = new Map<string, ReadonlySet<string>>([
	['Array', new Set(['isArray'])],
	['Boolean', new Set()],
	['Number', new Set(['isNaN', 'isFinite'])],
	['Object', new Set(['is'])],
]);

const functionName = (node: ts.FunctionLikeDeclaration, sourceFile: ts.SourceFile) => {
	if (ts.isConstructorDeclaration(node)) return 'constructor';
	if (node.name) return node.name.getText(sourceFile).replace(/^['"]|['"]$/g, '');
	const parent = node.parent;
	if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
	if (ts.isPropertyAssignment(parent)) return parent.name.getText(sourceFile);
	if (ts.isPropertyDeclaration(parent) && parent.name) return parent.name.getText(sourceFile);
	const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
	return `anonymous@${location.line + 1}:${location.character + 1}`;
};

const functionLocationPosition = (node: CollectableFunction, sourceFile: ts.SourceFile) => {
	if (node.name) return node.name.getStart(sourceFile);
	const parent = node.parent;
	if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.name) {
		return parent.name.getStart(sourceFile);
	}
	return node.getStart(sourceFile);
};

const isSupportedFunction = (
	node: ts.Node,
): node is SupportedFunction & { body: ts.ConciseBody } => {
	if (
		!ts.isFunctionDeclaration(node) &&
		!ts.isFunctionExpression(node) &&
		!ts.isArrowFunction(node) &&
		!ts.isMethodDeclaration(node) &&
		!ts.isGetAccessorDeclaration(node) &&
		!ts.isSetAccessorDeclaration(node)
	) {
		return false;
	}
	if (!node.body || ('asteriskToken' in node && node.asteriskToken)) return false;
	return true;
};

const singleReturnedExpression = (body: ts.ConciseBody): ts.Expression | undefined => {
	if (!ts.isBlock(body)) return body;
	if (body.statements.length === 0) return undefined;
	if (body.statements.length !== 1) return undefined;
	const statement = body.statements[0];
	if (!statement || !ts.isReturnStatement(statement)) return undefined;
	return statement.expression;
};

const isLiteralExpression = (expression: ts.Expression): boolean => {
	const node = peel(expression);
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
	if (ts.isNumericLiteral(node)) return true;
	if (
		node.kind === ts.SyntaxKind.TrueKeyword ||
		node.kind === ts.SyntaxKind.FalseKeyword ||
		node.kind === ts.SyntaxKind.NullKeyword
	) {
		return true;
	}
	if (ts.isIdentifier(node) && (node.text === 'undefined' || node.text === 'NaN')) return true;
	return false;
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

const identifierParams = (node: ts.FunctionLikeDeclaration): string[] => {
	const names: string[] = [];
	for (const parameter of node.parameters) {
		if (ts.isIdentifier(parameter.name) && parameter.name.text === 'this') continue;
		if (!ts.isIdentifier(parameter.name) || parameter.dotDotDotToken) return [];
		names.push(parameter.name.text);
	}
	return names;
};

const isIdentityFunction = (node: ts.FunctionLikeDeclaration): boolean => {
	const params = identifierParams(node);
	if (params.length !== 1 || !node.body) return false;
	const returned = singleReturnedExpression(node.body);
	if (!returned) return false;
	const value = peel(returned);
	return ts.isIdentifier(value) && value.text === params[0];
};

const isAllowedTypeCall = (expression: ts.Expression): boolean => {
	const callee = peel(expression);
	if (ts.isIdentifier(callee)) {
		return callee.text === 'Boolean';
	}
	if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return false;
	const allowed = ALLOWED_STATIC_CALLS.get(callee.expression.text);
	return !!allowed && ts.isIdentifier(callee.name) && allowed.has(callee.name.text);
};

const isPredicateAtom = (expression: ts.Expression): boolean => {
	const node = peel(expression);
	if (isLiteralExpression(node) || ts.isIdentifier(node)) return true;
	if (node.kind === ts.SyntaxKind.ThisKeyword) return true;
	if (ts.isPropertyAccessExpression(node)) return isPredicateAtom(node.expression);
	if (ts.isElementAccessExpression(node)) {
		return isPredicateAtom(node.expression) && isPredicateAtom(node.argumentExpression);
	}
	return false;
};

const isPredicateExpression = (expression: ts.Expression): boolean => {
	const node = peel(expression);
	if (ts.isTypeOfExpression(node)) return isPredicateAtom(node.expression);
	if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
		return isPredicateExpression(node.operand) || isPredicateAtom(node.operand);
	}
	if (ts.isBinaryExpression(node)) {
		const kind = node.operatorToken.kind;
		if (
			kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
			kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
			kind === ts.SyntaxKind.EqualsEqualsToken ||
			kind === ts.SyntaxKind.ExclamationEqualsToken ||
			kind === ts.SyntaxKind.LessThanToken ||
			kind === ts.SyntaxKind.GreaterThanToken ||
			kind === ts.SyntaxKind.LessThanEqualsToken ||
			kind === ts.SyntaxKind.GreaterThanEqualsToken ||
			kind === ts.SyntaxKind.AmpersandAmpersandToken ||
			kind === ts.SyntaxKind.BarBarToken ||
			kind === ts.SyntaxKind.QuestionQuestionToken ||
			kind === ts.SyntaxKind.InstanceOfKeyword
		) {
			const side = (value: ts.Expression) => isPredicateExpression(value) || isPredicateAtom(value);
			return side(node.left) && side(node.right);
		}
		return false;
	}
	if (ts.isCallExpression(node)) {
		return (
			isAllowedTypeCall(node.expression) &&
			node.arguments.every(
				(argument) => isPredicateExpression(argument) || isPredicateAtom(argument),
			)
		);
	}
	return false;
};

const bodyHasDisallowedControl = (body: ts.ConciseBody): boolean => {
	let found = false;
	const visit = (node: ts.Node) => {
		if (found) return;
		if (
			ts.isAwaitExpression(node) ||
			ts.isYieldExpression(node) ||
			ts.isThrowStatement(node) ||
			ts.isTryStatement(node) ||
			ts.isNewExpression(node)
		) {
			found = true;
			return;
		}
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
			found = true;
			return;
		}
		ts.forEachChild(node, visit);
	};
	visit(body);
	return found;
};

const isObjectEntriesWrapper = (body: ts.ConciseBody): boolean => {
	const returned = singleReturnedExpression(body);
	if (!returned) return false;
	let current: ts.Expression = peel(returned);
	while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
		const method = current.expression.name.getText();
		if (method === 'filter' || method === 'map' || method === 'flatMap') {
			current = peel(current.expression.expression);
			continue;
		}
		break;
	}
	if (!ts.isCallExpression(current) || !ts.isPropertyAccessExpression(current.expression)) {
		return false;
	}
	return (
		ts.isIdentifier(current.expression.expression) &&
		current.expression.expression.text === 'Object' &&
		ts.isIdentifier(current.expression.name) &&
		(current.expression.name.text === 'entries' ||
			current.expression.name.text === 'keys' ||
			current.expression.name.text === 'values')
	);
};

const SVELTE_REACTIVE_CALLBACKS = new Map([
	['derived', { name: '$derived', reason: 'svelte $derived callback', kind: 'derived' as const }],
	['user_effect', { name: '$effect', reason: 'svelte $effect callback', kind: 'effect' as const }],
	[
		'user_pre_effect',
		{ name: '$effect.pre', reason: 'svelte $effect.pre callback', kind: 'effect.pre' as const },
	],
]);

const SVELTE_EVENT_CALLBACKS = new Set(['delegated', 'event']);

const parameterNames = (node: ts.FunctionLikeDeclaration): string[] => {
	const names: string[] = [];
	for (const parameter of node.parameters) {
		if (ts.isIdentifier(parameter.name)) names.push(parameter.name.text);
	}
	return names;
};

const isSvelteComponentWrapper = (node: ts.FunctionLikeDeclaration): boolean => {
	const names = parameterNames(node);
	return names.includes('$$anchor') && names.includes('$$props');
};

const isSvelteGeneratedBlock = (node: ts.FunctionLikeDeclaration): boolean => {
	const names = parameterNames(node);
	if (names.includes('$$props')) return false;
	return names.includes('$$anchor') || names.includes('$$render');
};

const isSvelteChildPropThunk = (node: ts.FunctionLikeDeclaration): boolean => {
	const parent = node.parent;
	if (!parent || !ts.isPropertyAssignment(parent)) return false;
	const object = parent.parent;
	if (!object || !ts.isObjectLiteralExpression(object)) return false;
	const call = object.parent;
	if (!call || !ts.isCallExpression(call)) return false;
	return call.arguments.some((argument) => argument === object);
};

const isSimpleReadBody = (body: ts.ConciseBody): boolean => {
	const returned = singleReturnedExpression(body);
	if (!returned || bodyHasDisallowedControl(body)) return false;
	const value = peel(returned);
	if (ts.isIdentifier(value)) return true;
	if (ts.isPropertyAccessExpression(value) && isPredicateAtom(value)) return true;
	if (!ts.isCallExpression(value) || value.arguments.length !== 1) return false;
	const argument = value.arguments[0];
	if (!argument) return false;
	if (
		!ts.isPropertyAccessExpression(value.expression) ||
		!ts.isIdentifier(value.expression.expression)
	) {
		return false;
	}
	return (
		value.expression.expression.text === '$' &&
		ts.isIdentifier(value.expression.name) &&
		value.expression.name.text === 'get' &&
		ts.isIdentifier(peel(argument))
	);
};

const classifyBody = (
	node: ts.FunctionLikeDeclaration & { body: ts.ConciseBody },
	name: string,
	sourceFile: ts.SourceFile,
	filePath: string,
): {
	captureClass: CaptureClass;
	captureReason: string;
	inferredName?: string;
	reactiveKind?: 'derived' | 'effect' | 'effect.pre';
} => {
	if (isSvelteComponentWrapper(node)) {
		return { captureClass: 'structure', captureReason: 'svelte component wrapper' };
	}
	if (isSvelteCompiledPath(filePath) && /^\$[A-Za-z]/.test(name)) {
		return { captureClass: 'skip', captureReason: 'svelte store subscription' };
	}
	if (isSvelteCompiledPath(filePath)) {
		if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
			return { captureClass: 'skip', captureReason: 'svelte generated accessor' };
		}
		if (isSvelteGeneratedBlock(node)) {
			return { captureClass: 'skip', captureReason: 'svelte generated block' };
		}
		if (isSvelteChildPropThunk(node)) {
			const returned = singleReturnedExpression(node.body);
			if (
				isLiteralOnlyBody(node.body) ||
				isIdentityFunction(node) ||
				isSimpleReadBody(node.body) ||
				(returned !== undefined &&
					isPredicateExpression(returned) &&
					!bodyHasDisallowedControl(node.body))
			) {
				return { captureClass: 'skip', captureReason: 'svelte prop thunk' };
			}
			return { captureClass: 'full', captureReason: 'svelte user callback' };
		}
	}
	if (isSvelteCompiledPath(filePath)) {
		const runtimeMethod = svelteRuntimeMethod(node);
		if (runtimeMethod) {
			const reactive = SVELTE_REACTIVE_CALLBACKS.get(runtimeMethod);
			if (reactive) {
				if (isLiteralOnlyBody(node.body)) {
					return { captureClass: 'skip', captureReason: 'literal-only return' };
				}
				return {
					captureClass: 'reactive-sparse',
					captureReason: reactive.reason,
					inferredName: name === 'anonymous' ? reactive.name : undefined,
					reactiveKind: reactive.kind,
				};
			}
			if (SVELTE_EVENT_CALLBACKS.has(runtimeMethod)) {
				if (isLiteralOnlyBody(node.body)) {
					return { captureClass: 'skip', captureReason: 'literal-only return' };
				}
				return { captureClass: 'full', captureReason: 'svelte user callback' };
			}
			return { captureClass: 'skip', captureReason: 'svelte generated callback' };
		}
		if (enclosingSvelteRuntimeMethod(node)) {
			return { captureClass: 'skip', captureReason: 'svelte generated callback' };
		}
	}
	if (isLiteralOnlyBody(node.body)) {
		return { captureClass: 'skip', captureReason: 'literal-only return' };
	}
	if (isIdentityFunction(node)) {
		return { captureClass: 'structure', captureReason: 'identity wrapper' };
	}
	const returned = singleReturnedExpression(node.body);
	if (returned && isPredicateExpression(returned) && !bodyHasDisallowedControl(node.body)) {
		return { captureClass: 'structure', captureReason: 'tiny predicate' };
	}
	if (isObjectEntriesWrapper(node.body) && !bodyHasDisallowedControl(node.body)) {
		return { captureClass: 'structure', captureReason: 'object-entries wrapper' };
	}
	if (
		name === 'anonymous' &&
		node.body.getText(sourceFile).length < 80 &&
		!bodyHasDisallowedControl(node.body)
	) {
		return { captureClass: 'structure', captureReason: 'tiny anonymous helper' };
	}
	return { captureClass: 'full', captureReason: 'application function' };
};

export const classifyFunctions = (
	source: string,
	filePath: string,
	mapLocation?: SourceLocationMapper,
): FunctionClassification[] => {
	const sourceFile = parseSource(source, filePath);
	const absolutePath = resolve(filePath);
	const classifications: FunctionClassification[] = [];
	const visit = (node: ts.Node) => {
		if (isSupportedFunction(node) && node.body) {
			let location: { filePath: string; line: number; column: number } | undefined;
			if (isSvelteComponentWrapper(node)) {
				// Generated wrapper has no original token. Mapping its name lands on
				// $props, a type field, or a blank line between script and markup.
				location = { filePath: absolutePath, line: 1, column: 1 };
			} else {
				location = mappedLocation(
					sourceFile,
					functionLocationPosition(node, sourceFile),
					absolutePath,
					mapLocation,
				);
				if (!location) {
					ts.forEachChild(node, visit);
					return;
				}
			}
			const rawName = functionName(node, sourceFile).replace(/@\d+:\d+$/, '');
			const classified = classifyBody(node, rawName, sourceFile, filePath);
			const name = classified.inferredName ?? rawName;
			const plan = encodeFunctionPlan({
				filePath: location.filePath,
				name,
				line: location.line,
				column: location.column,
			});
			classifications.push({
				functionId: plan[0],
				name,
				captureClass: classified.captureClass,
				captureReason: classified.captureReason,
				line: location.line,
				column: location.column,
				filePath: location.filePath,
				start: node.getStart(sourceFile),
				end: node.end,
				bodyStart: node.body.getStart(sourceFile),
				bodyEnd: node.body.end,
				...(classified.reactiveKind ? { reactiveKind: classified.reactiveKind } : {}),
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	// A wrapper with no user functions is only Svelte's render entry. Recording it
	// puts a call on <script> because the generated function has no original token.
	const hasUserWork = classifications.some(
		(item) => item.captureClass === 'full' || item.captureClass === 'reactive-sparse',
	);

	if (!hasUserWork) {
		for (const item of classifications) {
			if (item.captureReason === 'svelte component wrapper') {
				item.captureClass = 'skip';
				item.captureReason = 'svelte presentational wrapper';
			}
		}
	}

	return classifications;
};
