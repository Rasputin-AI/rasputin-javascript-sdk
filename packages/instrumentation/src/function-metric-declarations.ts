import {
	canonicalizeFunctionIdentityPath,
	FUNCTION_IDENTITY_VERSION,
	type FunctionIdentityDeclarationKind,
	type FunctionIdentityScope,
	type FunctionMetricsDeclaration,
	functionIdentityKey,
	type ReleaseScopedFunctionIdentityDescriptor,
	type StableFunctionIdentityDescriptor,
	sha256Hex,
	sourceLocatorFromFile,
} from '@rasputin-ai/core';
import ts from 'typescript';
import { mappedLocation } from './collect-instrumentation-delta';
import type { SourceLocationMapper } from './transform-source';

type FunctionNode = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

export type FunctionMetricNode = {
	node: FunctionNode;
	runtimeId: string;
};

type Candidate = {
	node: FunctionNode;
	scopes: FunctionIdentityScope[];
	ancestorAmbiguous: boolean;
	binding: string | undefined;
	kind: FunctionIdentityDeclarationKind;
	isStatic: boolean;
	anchor: string | undefined;
	parent: number | undefined;
	runtimeId: string | undefined;
};

type AnchoredName = {
	binding: string;
	scopes: FunctionIdentityScope[];
};

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

const propertyText = (name: ts.PropertyName | undefined): string | undefined => {
	if (!name) return undefined;

	if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
		return name.text;
	}

	if (ts.isNoSubstitutionTemplateLiteral(name)) return name.text;

	return undefined;
};

const hasStaticModifier = (node: ts.Node): boolean => {
	if (!ts.canHaveModifiers(node)) return false;

	const modifiers = ts.getModifiers(node);
	if (!modifiers) return false;

	return modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
};

const memberIsStatic = (node: ts.FunctionLikeDeclaration): boolean => {
	if (hasStaticModifier(node)) return true;

	const parent = node.parent;
	const isPropertyValue = ts.isArrowFunction(node) || ts.isFunctionExpression(node);
	if (!isPropertyValue || !ts.isPropertyDeclaration(parent)) return false;

	return hasStaticModifier(parent);
};

const kindOf = (node: ts.FunctionLikeDeclaration): FunctionIdentityDeclarationKind => {
	if (ts.isConstructorDeclaration(node)) return 'constructor';
	if (ts.isGetAccessor(node)) return 'getter';
	if (ts.isSetAccessor(node)) return 'setter';
	if (ts.isMethodDeclaration(node)) return 'method';
	if (ts.isArrowFunction(node)) return 'arrow';

	return 'function';
};

const bindingOf = (node: ts.FunctionLikeDeclaration): string | undefined => {
	if (ts.isConstructorDeclaration(node)) return 'constructor';

	const ownName = propertyText(node.name);
	if (ownName) return ownName;

	const parent = node.parent;
	if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
		return parent.name.text;
	}

	if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
		return propertyText(parent.name);
	}

	return undefined;
};

const calleeText = (expression: ts.Expression): string | undefined => {
	if (ts.isIdentifier(expression)) return expression.text;

	if (!ts.isPropertyAccessExpression(expression) || !ts.isIdentifier(expression.name)) {
		return undefined;
	}

	const object = calleeText(expression.expression);
	if (!object) return undefined;

	return `${object}.${expression.name.text}`;
};

const soleCallbackCallee = (node: FunctionNode): ts.Expression | undefined => {
	const parent = node.parent;

	if (ts.isCallExpression(parent)) {
		if (parent.arguments.length !== 1 || parent.arguments[0] !== node) return undefined;
		return parent.expression;
	}

	if (!ts.isNewExpression(parent) || !parent.arguments) return undefined;
	if (parent.arguments.length !== 1 || parent.arguments[0] !== node) return undefined;

	return parent.expression;
};

const withScope = (
	scopes: FunctionIdentityScope[],
	kind: FunctionIdentityScope['kind'],
	name: string | undefined,
): FunctionIdentityScope[] => {
	if (!name) return scopes;
	return [...scopes, { kind, name }];
};

const fingerprintOf = (node: ts.Node, sourceFile: ts.SourceFile): string => {
	const printed = printer.printNode(ts.EmitHint.Unspecified, node, sourceFile);
	const normalized = printed.replace(/\s+/g, '');
	return `fp1_${sha256Hex(normalized)}`;
};

const sourceRange = (
	node: ts.Node,
	sourceFile: ts.SourceFile,
	filePath: string,
	mapLocation?: SourceLocationMapper,
): FunctionMetricsDeclaration['source_range'] => {
	const start = mappedLocation(sourceFile, node.getStart(sourceFile), filePath, mapLocation);
	const end = mappedLocation(sourceFile, node.end, filePath, mapLocation);
	if (!start || !end) return null;

	return {
		start_line: start.line,
		start_column: start.column,
		end_line: end.line,
		end_column: end.column,
	};
};

const isFunctionNode = (node: ts.Node): node is FunctionNode => {
	const isFunction =
		ts.isFunctionDeclaration(node) ||
		ts.isFunctionExpression(node) ||
		ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isGetAccessor(node) ||
		ts.isSetAccessor(node) ||
		ts.isConstructorDeclaration(node);

	return isFunction && Boolean(node.body);
};

const anchoredName = (
	candidate: Candidate,
	anchorCount: Map<string, number>,
): AnchoredName | undefined => {
	if (candidate.binding || !candidate.anchor) return undefined;
	if (anchorCount.get(candidate.anchor) !== 1) return undefined;

	const binding = candidate.anchor.split('.').at(-1) ?? candidate.anchor;
	return {
		binding,
		scopes: withScope(candidate.scopes, 'property', candidate.anchor),
	};
};

const stableDescriptor = (
	candidate: Candidate,
	packagePath: string | undefined,
	packageName: string | undefined,
	anchorCount: Map<string, number>,
): StableFunctionIdentityDescriptor | undefined => {
	const anchored = anchoredName(candidate, anchorCount);
	const binding = candidate.binding ?? anchored?.binding;
	const scopes = anchored?.scopes ?? candidate.scopes;
	if (candidate.ancestorAmbiguous || !binding || !packagePath || !packageName) return undefined;

	return {
		identity_version: FUNCTION_IDENTITY_VERSION,
		identity_kind: 'stable',
		source_basis: 'package',
		package_name: packageName,
		path: packagePath,
		scopes,
		declaration_kind: candidate.kind,
		binding_name: binding,
		is_static: candidate.isStatic,
	};
};

const walkCandidates = (
	sourceFile: ts.SourceFile,
	runtimeIdByNode: ReadonlyMap<FunctionNode, string>,
): Candidate[] => {
	const candidates: Candidate[] = [];

	const visit = (
		node: ts.Node,
		scopes: FunctionIdentityScope[],
		ancestorAmbiguous: boolean,
		parent: number | undefined,
	) => {
		if (isFunctionNode(node)) {
			const binding = bindingOf(node);
			const index = candidates.length;
			const callee = binding ? undefined : soleCallbackCallee(node);

			candidates.push({
				node,
				scopes,
				ancestorAmbiguous,
				binding,
				kind: kindOf(node),
				isStatic: memberIsStatic(node),
				anchor: callee ? calleeText(callee) : undefined,
				parent,
				runtimeId: runtimeIdByNode.get(node),
			});

			const nextScopes =
				binding && !ancestorAmbiguous ? withScope(scopes, 'function', binding) : scopes;
			const childAmbiguous = ancestorAmbiguous || !binding;
			ts.forEachChild(node, (child) => visit(child, nextScopes, childAmbiguous, index));
			return;
		}

		if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
			const next = withScope(scopes, 'class', node.name.text);
			ts.forEachChild(node, (child) => visit(child, next, ancestorAmbiguous, parent));
			return;
		}

		if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
			const next = withScope(scopes, 'namespace', node.name.text);
			ts.forEachChild(node, (child) => visit(child, next, ancestorAmbiguous, parent));
			return;
		}

		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			ts.isObjectLiteralExpression(node.initializer)
		) {
			visit(
				node.initializer,
				withScope(scopes, 'object', node.name.text),
				ancestorAmbiguous,
				parent,
			);
			return;
		}

		if (
			ts.isPropertyAssignment(node) &&
			node.initializer &&
			ts.isObjectLiteralExpression(node.initializer)
		) {
			const name = propertyText(node.name);
			visit(node.initializer, withScope(scopes, 'property', name), ancestorAmbiguous, parent);
			return;
		}

		ts.forEachChild(node, (child) => visit(child, scopes, ancestorAmbiguous, parent));
	};

	visit(sourceFile, [], false, undefined);
	return candidates;
};

const blockDescendants = (
	candidates: readonly Candidate[],
	blocked: Set<number>,
	index: number,
) => {
	if (blocked.has(index)) return;

	blocked.add(index);

	for (let child = 0; child < candidates.length; child += 1) {
		const candidate = candidates[child];
		if (candidate?.parent === index) blockDescendants(candidates, blocked, child);
	}
};

const releaseScopedDescriptor = (runtimeId: string): ReleaseScopedFunctionIdentityDescriptor => ({
	identity_version: FUNCTION_IDENTITY_VERSION,
	identity_kind: 'release_scoped',
	declaration_id: runtimeId,
});

export const collectFunctionMetricDeclarations = (input: {
	sourceFile: ts.SourceFile;
	filePath: string;
	functions: readonly FunctionMetricNode[];
	originalAst: boolean;
	mapLocation?: SourceLocationMapper;
}): FunctionMetricsDeclaration[] => {
	const runtimeIdByNode = new Map(input.functions.map((item) => [item.node, item.runtimeId]));
	const candidates = walkCandidates(input.sourceFile, runtimeIdByNode);

	const anchorCount = new Map<string, number>();
	for (const candidate of candidates) {
		if (!candidate.anchor) continue;
		anchorCount.set(candidate.anchor, (anchorCount.get(candidate.anchor) ?? 0) + 1);
	}

	const locator = input.originalAst ? sourceLocatorFromFile(input.filePath) : undefined;
	const packageName = locator?.packageName;

	const packagePath =
		locator && packageName
			? canonicalizeFunctionIdentityPath(locator.packageRelativePath)
			: undefined;

	const rows = candidates.map((candidate) => ({
		candidate,
		descriptor: stableDescriptor(candidate, packagePath, packageName, anchorCount),
	}));

	const keyCount = new Map<string, number>();
	for (const row of rows) {
		if (!row.descriptor) continue;
		const key = functionIdentityKey(row.descriptor);
		keyCount.set(key, (keyCount.get(key) ?? 0) + 1);
	}

	const blocked = new Set<number>();
	for (const [index, row] of rows.entries()) {
		if (!row.descriptor) {
			blockDescendants(candidates, blocked, index);
			continue;
		}

		const key = functionIdentityKey(row.descriptor);
		if ((keyCount.get(key) ?? 0) > 1) blockDescendants(candidates, blocked, index);
	}

	const declarations: FunctionMetricsDeclaration[] = [];
	for (const [index, row] of rows.entries()) {
		const runtimeId = row.candidate.runtimeId;
		if (!runtimeId) continue;

		const range = sourceRange(
			row.candidate.node,
			input.sourceFile,
			input.filePath,
			input.mapLocation,
		);
		const fingerprint = input.originalAst
			? fingerprintOf(row.candidate.node, input.sourceFile)
			: null;
		const stable = blocked.has(index) ? undefined : row.descriptor;

		if (stable) {
			declarations.push({
				runtime_id: runtimeId,
				logical_key: functionIdentityKey(stable),
				identity_kind: 'stable',
				descriptor: stable,
				source_range: range,
				implementation_fingerprint: fingerprint,
			});
			continue;
		}

		const descriptor = releaseScopedDescriptor(runtimeId);

		declarations.push({
			runtime_id: runtimeId,
			logical_key: functionIdentityKey(descriptor),
			identity_kind: 'release_scoped',
			descriptor,
			source_range: range,
			implementation_fingerprint: fingerprint,
		});
	}

	return declarations;
};
