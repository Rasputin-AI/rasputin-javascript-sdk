/**
 * Svelte compiler shapes in already-compiled JS. Isolated so a later Svelte
 * adapter can own this without changing the generic browser pipeline.
 */
import ts from 'typescript';

const SVELTE_TEMPLATE_FACTORIES = new Set(['from_html', 'from_svg', 'template']);
const SVELTE_PROP_GETTERS = new Set(['prop', 'prop_source']);

const isFunctionLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
	ts.isFunctionDeclaration(node) ||
	ts.isFunctionExpression(node) ||
	ts.isArrowFunction(node) ||
	ts.isMethodDeclaration(node) ||
	ts.isGetAccessorDeclaration(node) ||
	ts.isSetAccessorDeclaration(node);

const isDescendant = (root: ts.Node, node: ts.Node): boolean => {
	let current: ts.Node | undefined = node;
	while (current) {
		if (current === root) return true;
		current = current.parent;
	}
	return false;
};

export const svelteCallMethod = (
	call: ts.CallExpression | ts.NewExpression,
): string | undefined => {
	const callee = call.expression;
	if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) {
		return undefined;
	}
	if (callee.expression.text !== '$' || !ts.isIdentifier(callee.name)) return undefined;
	return callee.name.text;
};

export const svelteRuntimeMethod = (node: ts.FunctionLikeDeclaration): string | undefined => {
	const parent = node.parent;
	if (!parent || !ts.isCallExpression(parent)) return undefined;
	if (!parent.arguments.some((argument) => argument === node)) return undefined;
	return svelteCallMethod(parent);
};

export const enclosingSvelteRuntimeMethod = (
	node: ts.FunctionLikeDeclaration,
): string | undefined => {
	const direct = svelteRuntimeMethod(node);
	if (direct) return direct;
	let current: ts.Node = node;
	let parent: ts.Node | undefined = node.parent;
	while (parent) {
		if (isFunctionLike(parent) && parent.body) {
			if (current === parent.body || isDescendant(parent.body, current)) return undefined;
		}
		if (ts.isCallExpression(parent)) {
			const method = svelteCallMethod(parent);
			if (
				method &&
				parent.arguments.some((argument) => argument === current || isDescendant(argument, current))
			) {
				return method;
			}
		}
		current = parent;
		parent = parent.parent;
	}
	return undefined;
};

export const svelteGeneratedIdentifierCallees = (sourceFile: ts.SourceFile): Set<string> => {
	const names = new Set<string>();
	const visit = (node: ts.Node) => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			ts.isCallExpression(node.initializer)
		) {
			const method = svelteCallMethod(node.initializer);
			if (method && (SVELTE_TEMPLATE_FACTORIES.has(method) || SVELTE_PROP_GETTERS.has(method))) {
				names.add(node.name.text);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return names;
};

export const isSvelteCompilerCall = (
	call: ts.CallExpression | ts.NewExpression,
	sourceFile: ts.SourceFile,
	identifierCallees?: Set<string>,
): boolean => {
	if (svelteCallMethod(call)) return true;
	if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
	if (call.expression.text.startsWith('$$')) return true;
	const names = identifierCallees ?? svelteGeneratedIdentifierCallees(sourceFile);
	return names.has(call.expression.text);
};
