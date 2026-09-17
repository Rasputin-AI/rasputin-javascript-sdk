/**
 * Compile-time expression observation sites.
 *
 * Wraps already-evaluated safe reads once. Sensitive names are suppressed
 * here; the runtime must not re-read getters or walk objects.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { propertyNameIsSensitive } from '@rasputin-ai/core';
import ts from 'typescript';
import type { FunctionClassification } from './classify-function';
import { applyEdits, type Edit } from './edits';
import { parseSource, peel } from './parse-source';

export type ExpressionSiteKind = 'property-read' | 'optional-chain';

export type ExpressionSite = {
	siteId: string;
	emitId: number;
	filePath: string;
	line: number;
	column: number;
	kind: ExpressionSiteKind;
	sourceText: string;
	start: number;
	end: number;
};

export type WrapExpressionOptions = {
	classifications?: FunctionClassification[];
	emitIds?: { value: number };
};

const OBSERVE_CALLEE = 'globalThis.__rasputinO';

const siteIdFor = (filePath: string, line: number, column: number, text: string): string => {
	const digest = createHash('sha256')
		.update(`${resolve(filePath)}:${line}:${column}:${text}`)
		.digest('base64url')
		.slice(0, 16);
	return `rs_${digest}`;
};

const isAssignmentOperator = (kind: ts.SyntaxKind): boolean =>
	kind === ts.SyntaxKind.EqualsToken ||
	kind === ts.SyntaxKind.PlusEqualsToken ||
	kind === ts.SyntaxKind.MinusEqualsToken ||
	kind === ts.SyntaxKind.AsteriskEqualsToken ||
	kind === ts.SyntaxKind.SlashEqualsToken ||
	kind === ts.SyntaxKind.PercentEqualsToken ||
	kind === ts.SyntaxKind.AmpersandEqualsToken ||
	kind === ts.SyntaxKind.BarEqualsToken ||
	kind === ts.SyntaxKind.CaretEqualsToken ||
	kind === ts.SyntaxKind.LessThanLessThanEqualsToken ||
	kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken ||
	kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
	kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken ||
	kind === ts.SyntaxKind.BarBarEqualsToken ||
	kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
	kind === ts.SyntaxKind.QuestionQuestionEqualsToken;

const isSafeLiteral = (expression: ts.Expression): boolean => {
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
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.MinusToken &&
		ts.isNumericLiteral(node.operand)
	) {
		return true;
	}
	return (
		ts.isVoidExpression(node) &&
		ts.isNumericLiteral(peel(node.expression)) &&
		peel(node.expression).getText() === '0'
	);
};

const isPropertyRead = (
	node: ts.Node,
): node is ts.PropertyAccessExpression | ts.ElementAccessExpression => {
	if (ts.isPropertyAccessExpression(node)) {
		return (
			!ts.isPrivateIdentifier(node.name) && node.expression.kind !== ts.SyntaxKind.SuperKeyword
		);
	}
	if (ts.isElementAccessExpression(node)) {
		return node.expression.kind !== ts.SyntaxKind.SuperKeyword;
	}
	return false;
};

const isMetaChain = (node: ts.Expression): boolean => {
	if (ts.isMetaProperty(node)) return true;
	if (ts.isPropertyAccessExpression(node)) return isMetaChain(node.expression);
	if (ts.isElementAccessExpression(node)) return isMetaChain(node.expression);
	return false;
};

const isPatternParent = (parent: ts.Node, child: ts.Node): boolean => {
	if (ts.isParenthesizedExpression(parent) && parent.expression === child) return true;
	if (ts.isAsExpression(parent) && parent.expression === child) return true;
	if (ts.isTypeAssertionExpression(parent) && parent.expression === child) return true;
	if (ts.isNonNullExpression(parent) && parent.expression === child) return true;
	if (ts.isSatisfiesExpression(parent) && parent.expression === child) return true;
	if (ts.isPropertyAssignment(parent) && parent.initializer === child) return true;
	if (ts.isShorthandPropertyAssignment(parent)) return true;
	if (ts.isSpreadAssignment(parent) && parent.expression === child) return true;
	if (ts.isSpreadElement(parent) && parent.expression === child) return true;
	if (ts.isArrayLiteralExpression(parent)) return true;
	if (ts.isObjectLiteralExpression(parent)) return true;
	return false;
};

const isAssignmentTarget = (node: ts.Node): boolean => {
	let current = node;
	while (current.parent) {
		const parent = current.parent;
		if (ts.isComputedPropertyName(parent) && parent.expression === current) return false;
		if (ts.isBinaryExpression(parent) && isAssignmentOperator(parent.operatorToken.kind)) {
			return parent.left === current;
		}
		if (
			(ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
			parent.initializer === current
		) {
			return true;
		}
		if (!isPatternParent(parent, current)) return false;
		current = parent;
	}
	return false;
};

const isValueContext = (node: ts.Node): boolean => {
	if (isAssignmentTarget(node)) return false;
	const parent = node.parent;
	if (!parent) return false;
	if (ts.isVariableDeclaration(parent) && parent.initializer === node) return true;
	if (ts.isReturnStatement(parent) && parent.expression === node) return true;
	if (ts.isPropertyAssignment(parent) && parent.initializer === node) return true;
	if (
		ts.isParenthesizedExpression(parent) ||
		ts.isNonNullExpression(parent) ||
		ts.isAsExpression(parent) ||
		ts.isTypeAssertionExpression(parent) ||
		ts.isSatisfiesExpression(parent)
	) {
		return isValueContext(parent);
	}
	return false;
};

const isCoalesceWithLiteral = (node: ts.Node): node is ts.BinaryExpression => {
	if (!ts.isBinaryExpression(node)) return false;
	const operator = node.operatorToken.kind;
	if (operator !== ts.SyntaxKind.QuestionQuestionToken && operator !== ts.SyntaxKind.BarBarToken) {
		return false;
	}
	return isSafeLiteral(node.right);
};

const shouldWrapPropertyRead = (
	node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): boolean => {
	if (isMetaChain(node)) return false;
	const parent = node.parent;
	if (!parent) return false;
	if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return false;
	if (ts.isElementAccessExpression(parent) && parent.expression === node) return false;
	if (ts.isCallExpression(parent) && parent.expression === node) return false;
	if (ts.isNewExpression(parent) && parent.expression === node) return false;
	if (ts.isTaggedTemplateExpression(parent) && parent.tag === node) return false;
	if (ts.isDeleteExpression(parent)) return false;
	if (
		ts.isPrefixUnaryExpression(parent) &&
		(parent.operator === ts.SyntaxKind.PlusPlusToken ||
			parent.operator === ts.SyntaxKind.MinusMinusToken)
	) {
		return false;
	}
	if (
		ts.isPostfixUnaryExpression(parent) &&
		(parent.operator === ts.SyntaxKind.PlusPlusToken ||
			parent.operator === ts.SyntaxKind.MinusMinusToken)
	) {
		return false;
	}
	if (ts.isBinaryExpression(parent) && isAssignmentOperator(parent.operatorToken.kind)) {
		if (parent.left === node) return false;
	}
	if (isValueContext(node)) return true;
	if (isCoalesceWithLiteral(parent) && parent.left === node) {
		return isValueContext(parent);
	}
	return false;
};

const shouldWrapRead = (
	node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
	classifications: FunctionClassification[] | undefined,
	sourceFile: ts.SourceFile,
): boolean => {
	if (isAssignmentTarget(node)) return false;
	return shouldWrapPropertyRead(node) || isReactiveArrowValue(node, classifications, sourceFile);
};

const hasOptional = (node: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean =>
	!!node.questionDotToken;

const isInternalProperty = (
	node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): boolean => {
	if (ts.isPropertyAccessExpression(node)) return node.name.text.startsWith('__');
	if (
		!ts.isStringLiteral(node.argumentExpression) &&
		!ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)
	) {
		return false;
	}
	return node.argumentExpression.text.startsWith('__');
};

const staticPropertyName = (
	node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | undefined => {
	if (ts.isPropertyAccessExpression(node)) return node.name.text;
	if (
		ts.isStringLiteral(node.argumentExpression) ||
		ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)
	) {
		return node.argumentExpression.text;
	}
	return undefined;
};

const BROWSER_SENSITIVE_SURFACES = new Set([
	'value',
	'textContent',
	'innerText',
	'innerHTML',
	'href',
	'search',
	'URL',
]);

const isSensitiveRead = (
	node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): boolean => {
	const name = staticPropertyName(node);
	if (name === undefined) return false;
	return propertyNameIsSensitive(name) || BROWSER_SENSITIVE_SURFACES.has(name);
};

const allowsExpressionCapture = (owner: FunctionClassification): boolean =>
	owner.captureClass === 'full' ||
	owner.captureClass === 'reactive-sparse' ||
	owner.captureReason === 'svelte component wrapper';

const isReactiveArrowValue = (
	node: ts.Node,
	classifications: FunctionClassification[] | undefined,
	sourceFile: ts.SourceFile,
): boolean => {
	let current: ts.Node | undefined = node;
	while (current) {
		const parent: ts.Node | undefined = current.parent;
		if (!parent) return false;
		if (ts.isArrowFunction(parent) && parent.body === current) {
			const owner = owningFunction(node.getStart(sourceFile), classifications);
			return owner?.captureClass === 'reactive-sparse';
		}
		if (
			ts.isBinaryExpression(parent) &&
			(parent.left === current || parent.right === current) &&
			!isAssignmentOperator(parent.operatorToken.kind)
		) {
			current = parent;
			continue;
		}
		if (
			ts.isParenthesizedExpression(parent) ||
			ts.isNonNullExpression(parent) ||
			ts.isAsExpression(parent) ||
			ts.isTypeAssertionExpression(parent) ||
			ts.isSatisfiesExpression(parent)
		) {
			current = parent;
			continue;
		}
		return false;
	}
	return false;
};

const owningFunction = (
	position: number,
	classifications: FunctionClassification[] | undefined,
): FunctionClassification | undefined => {
	if (!classifications || classifications.length === 0) return undefined;
	let owner: FunctionClassification | undefined;
	let span = Number.POSITIVE_INFINITY;
	for (const item of classifications) {
		if (position < item.bodyStart || position >= item.bodyEnd) continue;
		const size = item.bodyEnd - item.bodyStart;
		if (size < span) {
			owner = item;
			span = size;
		}
	}
	return owner;
};

export const collectObserveSiteEdits = (
	source: string,
	filePath: string,
	options: WrapExpressionOptions = {},
	sourceFile = parseSource(source, filePath),
): { edits: Edit[]; sites: ExpressionSite[] } => {
	const absolutePath = resolve(filePath);
	const emitIds = options.emitIds ?? { value: 1 };
	const queued: Array<{ start: number; end: number; site: ExpressionSite }> = [];
	const visit = (node: ts.Node) => {
		if (
			isPropertyRead(node) &&
			shouldWrapRead(node, options.classifications, sourceFile) &&
			!isInternalProperty(node) &&
			!isSensitiveRead(node)
		) {
			if (options.classifications) {
				const owner = owningFunction(node.getStart(sourceFile), options.classifications);
				if (!owner || !allowsExpressionCapture(owner)) {
					ts.forEachChild(node, visit);
					return;
				}
			}
			const start = node.getStart(sourceFile);
			const text = node.getText(sourceFile);
			const location = sourceFile.getLineAndCharacterOfPosition(start);
			const line = location.line + 1;
			const column = location.character + 1;
			queued.push({
				start,
				end: node.end,
				site: {
					siteId: siteIdFor(absolutePath, line, column, text),
					emitId: emitIds.value++,
					filePath: absolutePath,
					line,
					column,
					kind: hasOptional(node) ? 'optional-chain' : 'property-read',
					sourceText: text.length > 80 ? `${text.slice(0, 77)}...` : text,
					start,
					end: node.end,
				},
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);

	queued.sort((left, right) => right.start - left.start);
	const applied: ExpressionSite[] = [];
	const edits: Edit[] = [];
	let lastStart = Number.POSITIVE_INFINITY;
	for (const item of queued) {
		if (item.end > lastStart) continue;
		edits.push({
			position: item.start,
			text: `${OBSERVE_CALLEE}(${item.site.emitId},`,
			deleteCount: 0,
			depth: 20,
			width: item.end - item.start,
			kind: 'open',
		});
		edits.push({
			position: item.end,
			text: ')',
			deleteCount: 0,
			depth: 20,
			width: item.end - item.start,
			kind: 'close',
		});
		applied.push(item.site);
		lastStart = item.start;
	}
	applied.reverse();
	return { edits, sites: applied };
};

export const wrapExpressionSites = (
	source: string,
	filePath: string,
	options: WrapExpressionOptions = {},
): { code: string; sites: ExpressionSite[] } => {
	const collected = collectObserveSiteEdits(source, filePath, options);
	return { code: applyEdits(source, collected.edits), sites: collected.sites };
};
