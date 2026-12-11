/**
 * A method frame is named after its class, as `Orders.find`, and V8 takes that name from the code
 * rather than from the class's `name`, which `keepNames` preserves. esbuild renames classes, so the
 * names as written are recorded in the source map for the running app.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { originalPositionFor, sourceContentFor, TraceMap } from '@jridgewell/trace-mapping';
import {
	BUNDLED_CLASSES_FIELD,
	BUNDLED_SOURCES_FIELD,
	type BundledClasses,
	type BundledSources,
} from '@rasputin-ai/core';
import ts from 'typescript';

const IDENTIFIER = /^[$_\p{ID_Start}][$\p{ID_Continue}]*/u;

/** What a source holds at the place of an anonymous class, which has no name to restore. */
const NOT_A_NAME = new Set(['class', 'default', 'export']);

/** A class without a name of its own takes the one of the variable it is assigned to. */
const nameNodeOf = (node: ts.ClassLikeDeclaration): ts.Identifier | undefined => {
	if (node.name) return node.name;

	const { parent } = node;
	if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name;
	if (ts.isBinaryExpression(parent) && ts.isIdentifier(parent.left)) return parent.left;

	return undefined;
};

const classNameNodes = (sourceFile: ts.SourceFile): ts.Identifier[] => {
	const names: ts.Identifier[] = [];

	const visit = (node: ts.Node) => {
		const name = ts.isClassLike(node) ? nameNodeOf(node) : undefined;
		if (name) names.push(name);

		ts.forEachChild(node, visit);
	};
	visit(sourceFile);

	return names;
};

/** Compiled packages often name sources they do not ship, whose class names stay as built. */
const readSource = (filePath: string): string => {
	if (!existsSync(filePath)) return '';

	return readFileSync(filePath, 'utf8');
};

export const withRenamedClasses = (code: string, payload: string, mapDirectory: string): string => {
	const map = JSON.parse(payload) as { [BUNDLED_SOURCES_FIELD]: BundledSources };
	const traceMap = new TraceMap(payload);
	const sourceFile = ts.createSourceFile('bundle.js', code, ts.ScriptTarget.Latest, true);
	const sourceLines = new Map<string, string[]>();

	const linesOf = (source: string): string[] => {
		const known = sourceLines.get(source);
		if (known) return known;

		const content = sourceContentFor(traceMap, source) ?? readSource(resolve(mapDirectory, source));
		const lines = content.split('\n');
		sourceLines.set(source, lines);

		return lines;
	};

	/** The name the app's source gives the class, or `undefined` when it is not the app's class. */
	const originalNameOf = (name: ts.Identifier): string | undefined => {
		const { line, character } = sourceFile.getLineAndCharacterOfPosition(name.getStart(sourceFile));
		const position = originalPositionFor(traceMap, { line: line + 1, column: character });
		if (!position.source || !map[BUNDLED_SOURCES_FIELD][position.source]) return undefined;

		const written = linesOf(position.source)[position.line - 1]?.slice(position.column);
		const original = IDENTIFIER.exec(written ?? '')?.[0];
		if (!original || NOT_A_NAME.has(original)) return undefined;

		return original;
	};

	const originals = new Map<string, Set<string>>();

	for (const name of classNameNodes(sourceFile)) {
		const original = originalNameOf(name);
		if (!original) continue;

		const sameName = originals.get(name.text) ?? new Set<string>();
		originals.set(name.text, sameName.add(original));
	}

	const classes: BundledClasses = {};

	// Minifiers reuse short names between scopes. A guess could name the wrong class, so skip those.
	for (const [name, [original, ...others]] of originals) {
		if (original && original !== name && others.length === 0) classes[name] = original;
	}

	return JSON.stringify({ ...map, [BUNDLED_CLASSES_FIELD]: classes });
};
