/**
 * Walks the TypeScript AST while a module is being transformed and records the static facts
 * Rasputin needs for replay: instrumented functions, call sites, and parameter destructuring
 * bindings. transform-source calls these collectors and passes the delta to the manifest
 * registry so the server can map runtime locations back to Git.
 */
import type { InstrumentationArgIdentifier, InstrumentationParamBinding } from '@rasputin-ai/core';
import ts from 'typescript';

type SourceLocation = {
	filePath: string;
	line: number;
	column: number;
};

type SourceLocationMapper = (location: SourceLocation) => SourceLocation | undefined;

type RawManifestCallSite = {
	callerSourceToken: string;
	calleeName: string;
	calleeText: string;
	filePath: string;
	line: number;
	column: number;
	endLine: number;
	endColumn: number;
	resultBinding: string | null;
	argIdentifiers: InstrumentationArgIdentifier[];
};

type RawManifestDestructure = {
	callerSourceToken: string;
	sourceParam: string;
	filePath: string;
	line: number;
	column: number;
	binding: InstrumentationParamBinding;
};

type CollectContext = {
	sourceFile: ts.SourceFile;
	mapLocation?: SourceLocationMapper;
	absolutePath: string;
};

export type RawManifestFunction = {
	sourceToken: string;
	filePath: string;
	name: string;
	startLine: number;
	startColumn: number;
	endLine: number;
	endColumn: number;
	params: InstrumentationParamBinding[];
	paramNames: Set<string>;
};

export type InstrumentationManifestDelta = {
	functions: RawManifestFunction[];
	callSites: RawManifestCallSite[];
	destructures: RawManifestDestructure[];
};

const paramBindingFromName = (
	name: ts.BindingName,
	sourceFile: ts.SourceFile,
): InstrumentationParamBinding => {
	if (ts.isIdentifier(name)) return { kind: 'identifier', name: name.text };

	if (ts.isArrayBindingPattern(name)) {
		const elements = name.elements.map(
			(element): InstrumentationParamBinding | { kind: 'omitted' } => {
				if (ts.isOmittedExpression(element)) return { kind: 'omitted' };
				const binding = paramBindingFromName(element.name, sourceFile);
				if (element.dotDotDotToken) return { kind: 'rest', binding };
				return binding;
			},
		);
		return { kind: 'array', elements };
	}

	const properties: Array<{ key: string; binding: InstrumentationParamBinding }> =
		name.elements.map((element) => {
			const binding = paramBindingFromName(element.name, sourceFile);
			const key = element.propertyName
				? element.propertyName.getText(sourceFile).replace(/^['"]|['"]$/g, '')
				: ts.isIdentifier(element.name)
					? element.name.text
					: element.name.getText(sourceFile);
			if (element.dotDotDotToken) {
				const rest: InstrumentationParamBinding = { kind: 'rest', binding };
				return { key, binding: rest };
			}
			return { key, binding };
		});
	return { kind: 'object', properties };
};

export const collectFunctionParams = (
	node: ts.FunctionLikeDeclaration,
	sourceFile: ts.SourceFile,
): { params: InstrumentationParamBinding[]; paramNames: Set<string> } => {
	const params: InstrumentationParamBinding[] = [];
	for (const parameter of node.parameters) {
		if (ts.isIdentifier(parameter.name) && parameter.name.text === 'this') continue;
		const binding = paramBindingFromName(parameter.name, sourceFile);
		params.push(parameter.dotDotDotToken ? { kind: 'rest', binding } : binding);
	}
	return { params, paramNames: identifierNames(params) };
};

const identifierNames = (bindings: InstrumentationParamBinding[]): Set<string> => {
	const names = new Set<string>();
	const walk = (node: InstrumentationParamBinding) => {
		if (node.kind === 'identifier') {
			names.add(node.name);
			return;
		}
		if (node.kind === 'rest') {
			walk(node.binding);
			return;
		}
		if (node.kind === 'object') {
			for (const property of node.properties) walk(property.binding);
			return;
		}
		if (node.kind === 'array') {
			for (const element of node.elements) {
				if (element.kind !== 'omitted') walk(element);
			}
		}
	};
	for (const item of bindings) walk(item);
	return names;
};

export const mappedLocation = (
	sourceFile: ts.SourceFile,
	position: number,
	absolutePath: string,
	mapLocation?: SourceLocationMapper,
) => {
	const generated = sourceFile.getLineAndCharacterOfPosition(position);
	const raw = {
		filePath: absolutePath,
		line: generated.line + 1,
		column: generated.character + 1,
	};
	return mapLocation ? mapLocation(raw) : raw;
};

const unwrapExpression = (expression: ts.Expression): ts.Expression => {
	let current = expression;
	while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current)) {
		current = current.expression;
	}
	if (ts.isAwaitExpression(current)) return unwrapExpression(current.expression);
	return current;
};

const calleeFromExpression = (
	expression: ts.Expression,
	sourceFile: ts.SourceFile,
): { calleeName: string; calleeText: string } | null => {
	const current = unwrapExpression(expression);
	if (ts.isIdentifier(current)) {
		return { calleeName: current.text, calleeText: current.text };
	}
	if (ts.isPropertyAccessExpression(current) && ts.isIdentifier(current.name)) {
		return {
			calleeName: current.name.text,
			calleeText: current.getText(sourceFile).replace(/\s+/g, ''),
		};
	}
	return null;
};

const resultBindingForCall = (call: ts.CallExpression | ts.NewExpression): string | null => {
	let node: ts.Node = call.parent;
	if (ts.isAwaitExpression(node)) node = node.parent;
	if (!ts.isVariableDeclaration(node)) return null;
	if (!ts.isIdentifier(node.name)) return null;
	const initializer = node.initializer;
	if (!initializer) return null;
	const inner = unwrapExpression(initializer);
	if (inner !== call) return null;
	return node.name.text;
};

const argIdentifiersForCall = (
	call: ts.CallExpression | ts.NewExpression,
): InstrumentationArgIdentifier[] => {
	const identifiers: InstrumentationArgIdentifier[] = [];
	call.arguments?.forEach((argument, index) => {
		if (ts.isIdentifier(argument)) {
			identifiers.push({ index, kind: 'identifier', name: argument.text });
			return;
		}
		if (!ts.isObjectLiteralExpression(argument)) return;
		const properties: Array<{ key: string; name: string }> = [];
		for (const property of argument.properties) {
			if (ts.isShorthandPropertyAssignment(property)) {
				properties.push({ key: property.name.text, name: property.name.text });
				continue;
			}
			if (
				ts.isPropertyAssignment(property) &&
				ts.isIdentifier(property.name) &&
				ts.isIdentifier(property.initializer)
			) {
				properties.push({ key: property.name.text, name: property.initializer.text });
			}
		}
		if (properties.length > 0) {
			identifiers.push({ index, kind: 'object', properties });
		}
	});
	return identifiers;
};

export const collectCallSite = (
	call: ts.CallExpression | ts.NewExpression,
	caller: RawManifestFunction,
	context: CollectContext,
): RawManifestCallSite | null => {
	const callee = calleeFromExpression(call.expression, context.sourceFile);
	if (!callee) return null;
	const start = mappedLocation(
		context.sourceFile,
		call.getStart(context.sourceFile),
		context.absolutePath,
		context.mapLocation,
	);
	const end = mappedLocation(
		context.sourceFile,
		call.end,
		context.absolutePath,
		context.mapLocation,
	);
	if (!start || !end) return null;
	return {
		callerSourceToken: caller.sourceToken,
		calleeName: callee.calleeName,
		calleeText: callee.calleeText,
		filePath: start.filePath,
		line: start.line,
		column: start.column,
		endLine: end.line,
		endColumn: end.column,
		resultBinding: resultBindingForCall(call),
		argIdentifiers: argIdentifiersForCall(call),
	};
};

export const collectParamDestructure = (
	declaration: ts.VariableDeclaration,
	caller: RawManifestFunction,
	context: CollectContext,
): RawManifestDestructure | null => {
	if (!declaration.initializer || !ts.isIdentifier(declaration.initializer)) return null;
	if (!ts.isObjectBindingPattern(declaration.name) && !ts.isArrayBindingPattern(declaration.name)) {
		return null;
	}
	const sourceParam = declaration.initializer.text;
	if (!caller.paramNames.has(sourceParam)) return null;
	const start = mappedLocation(
		context.sourceFile,
		declaration.getStart(context.sourceFile),
		context.absolutePath,
		context.mapLocation,
	);
	if (!start) return null;
	return {
		callerSourceToken: caller.sourceToken,
		sourceParam,
		filePath: start.filePath,
		line: start.line,
		column: start.column,
		binding: paramBindingFromName(declaration.name, context.sourceFile),
	};
};
