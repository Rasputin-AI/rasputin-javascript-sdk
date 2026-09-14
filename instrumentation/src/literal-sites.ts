/**
 * Compiler-known object/array identities.
 *
 * Wraps object and array literals so the constructed identity can be marked
 * verified-ordinary. Capture walks current own descriptors later. Nested
 * literals are wrapped independently so trust is never inherited.
 */
import ts from 'typescript';
import type { FunctionClassification } from './classify-function';
import { type Edit, wrap } from './edits';
import { parseSource } from './parse-source';

export const STRUCT_CALLEE = 'globalThis.__rasputinK';

const owningFunction = (
	position: number,
	classifications: FunctionClassification[],
): FunctionClassification | undefined => {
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

const allowsLiteralCapture = (owner: FunctionClassification): boolean =>
	owner.captureClass === 'full' || owner.captureClass === 'reactive-sparse';

const walkPeelParent = (node: ts.Node): ts.Node => {
	let current = node;
	while (current.parent) {
		const parent = current.parent;
		if (
			(ts.isParenthesizedExpression(parent) ||
				ts.isNonNullExpression(parent) ||
				ts.isAsExpression(parent) ||
				ts.isTypeAssertionExpression(parent) ||
				ts.isSatisfiesExpression(parent)) &&
			parent.expression === current
		) {
			current = parent;
			continue;
		}
		break;
	}
	return current;
};

const isCapturePosition = (node: ts.Node): boolean => {
	const current = walkPeelParent(node);
	const parent = current.parent;
	if (!parent) return false;
	if (ts.isReturnStatement(parent) && parent.expression === current) return true;
	if (ts.isArrowFunction(parent) && parent.body === current) return true;
	if (ts.isVariableDeclaration(parent) && parent.initializer === current) return true;
	if (
		ts.isBinaryExpression(parent) &&
		parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
		parent.right === current
	) {
		return true;
	}
	if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
		return parent.arguments?.some((argument) => argument === current) === true;
	}
	return false;
};

const isInAssignmentPattern = (node: ts.Node): boolean => {
	let current = walkPeelParent(node);
	while (current.parent) {
		const parent = current.parent;
		if (
			ts.isBinaryExpression(parent) &&
			parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			parent.left === current
		) {
			return true;
		}
		if (
			(ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
			parent.initializer === current
		) {
			return true;
		}
		if (
			ts.isPropertyAssignment(parent) ||
			ts.isShorthandPropertyAssignment(parent) ||
			ts.isSpreadAssignment(parent) ||
			ts.isObjectLiteralExpression(parent) ||
			ts.isArrayLiteralExpression(parent) ||
			ts.isParenthesizedExpression(parent) ||
			ts.isAsExpression(parent) ||
			ts.isTypeAssertionExpression(parent) ||
			ts.isNonNullExpression(parent) ||
			ts.isSatisfiesExpression(parent)
		) {
			current = walkPeelParent(parent);
			continue;
		}
		return false;
	}
	return false;
};

const isLiteralChild = (node: ts.Node): boolean => {
	const current = walkPeelParent(node);
	const parent = current.parent;
	if (!parent) return false;
	if (ts.isPropertyAssignment(parent) && parent.initializer === current) return true;
	if (ts.isArrayLiteralExpression(parent)) return true;
	return false;
};

const shouldRewrite = (
	node: ts.ObjectLiteralExpression | ts.ArrayLiteralExpression,
	classifications: FunctionClassification[],
	sourceFile: ts.SourceFile,
): boolean => {
	if (isInAssignmentPattern(node)) return false;
	const owner = owningFunction(node.getStart(sourceFile), classifications);
	if (!owner || !allowsLiteralCapture(owner)) return false;
	return isCapturePosition(node) || isLiteralChild(node);
};

export const collectLiteralSiteEdits = (
	source: string,
	filePath: string,
	options: {
		classifications: FunctionClassification[];
	},
	sourceFile = parseSource(source, filePath),
): { edits: Edit[] } => {
	const edits: Edit[] = [];
	const visit = (node: ts.Node) => {
		if (
			(ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) &&
			shouldRewrite(node, options.classifications, sourceFile)
		) {
			wrap(edits, node.getStart(sourceFile), node.end, `${STRUCT_CALLEE}(`, ')', 15);
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return { edits };
};
