/**
 * Load-time instrumentation must refuse rewritten source that the target runtime
 * cannot parse. TypeScript's transpile diagnostics miss some early errors, including
 * jumps to a label that no longer attaches to the intended statement.
 *
 * Engine validation uses `new Function`, not `vm.SourceTextModule`. On Bun the
 * module constructor does not parse, so invalid grammar would be trusted.
 */
import ts from 'typescript';

const transpileForVerification = (filePath: string, code: string) =>
	ts.transpileModule(code, {
		compilerOptions: {
			// ES2020 downlevel keeps native @decorators out of `new Function`.
			target: ts.ScriptTarget.ES2020,
			module: ts.ModuleKind.ESNext,
			allowJs: true,
			jsx: ts.JsxEmit.React,
			experimentalDecorators: true,
		},
		reportDiagnostics: true,
		fileName: filePath,
	});

const hasScanOrParseError = (diagnostics: ts.Diagnostic[] | undefined): boolean =>
	Boolean(
		diagnostics?.some(
			(diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error && diagnostic.code < 2000,
		),
	);

const scriptBodyForEngine = (emitted: string): string =>
	// File loaders strip a leading shebang; `new Function` does not.
	emitted.replace(/^#![^\n]*\n/, '').replaceAll('import.meta', '({})');

const looksTyped = (filePath: string): boolean => /\.[cm]?tsx?$/i.test(filePath);

const scriptKindFor = (filePath: string): ts.ScriptKind => {
	if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
	if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
	if (/\.[cm]?ts$/i.test(filePath)) return ts.ScriptKind.TS;
	return ts.ScriptKind.JS;
};

const isIterationStatement = (node: ts.Node): boolean =>
	ts.isForStatement(node) ||
	ts.isForOfStatement(node) ||
	ts.isForInStatement(node) ||
	ts.isWhileStatement(node) ||
	ts.isDoStatement(node);

const unwrapLabeled = (node: ts.Statement): ts.Statement => {
	let current = node;
	while (ts.isLabeledStatement(current)) current = current.statement;
	return current;
};

const hasInvalidLabelJump = (sourceFile: ts.SourceFile): boolean => {
	const visit = (node: ts.Node, labels: Map<string, boolean>): boolean => {
		if (ts.isFunctionLike(node)) {
			let nestedInvalid = false;
			ts.forEachChild(node, (child) => {
				if (visit(child, new Map())) nestedInvalid = true;
			});
			return nestedInvalid;
		}
		if (ts.isLabeledStatement(node)) {
			const next = new Map(labels);
			next.set(node.label.text, isIterationStatement(unwrapLabeled(node.statement)));
			return visit(node.statement, next);
		}
		if (ts.isContinueStatement(node) && node.label) {
			if (labels.get(node.label.text) !== true) return true;
		}
		if (ts.isBreakStatement(node) && node.label && !labels.has(node.label.text)) {
			return true;
		}
		let invalid = false;
		ts.forEachChild(node, (child) => {
			if (visit(child, labels)) invalid = true;
		});
		return invalid;
	};
	return visit(sourceFile, new Map());
};

const importSpecifier = `('[^']+'|"[^"]+")`;
const importAttributes = String.raw`(?:\s+with\s*\{[^}]*\})?`;

const stripModuleSyntax = (body: string): string =>
	body
		.replace(/\bexport\s+default\b/g, 'var __rasputinVerifyDefault =')
		.replace(new RegExp(String.raw`\bexport\s*\*[\s\S]*?from\s+${importSpecifier}`, 'g'), '')
		.replace(
			new RegExp(
				String.raw`\bexport\s*\{[^}]*\}\s*from\s+${importSpecifier}${importAttributes}`,
				'g',
			),
			'',
		)
		.replace(/\bexport\s*\{[^}]*\}/g, '')
		.replace(/\bexport\s+/g, '')
		.replace(
			new RegExp(
				String.raw`\bimport(?:\s+type)?\s+[\s\S]*?from\s+${importSpecifier}${importAttributes}`,
				'g',
			),
			'',
		)
		.replace(/\bimport\s+type\s+[\s\S]*?(?:;|\n)/g, '')
		.replace(new RegExp(String.raw`\bimport\s+${importSpecifier}${importAttributes}`, 'g'), '');

const engineAccepts = (body: string): boolean => {
	for (const candidate of [body, stripModuleSyntax(body)]) {
		try {
			new Function(candidate);
			return true;
		} catch {
			try {
				new Function(`return (async()=>{${candidate}\n})`);
				return true;
			} catch {
				// ESM + top-level await needs both strip and an async wrap.
			}
		}
	}
	return false;
};

const GLUED_INSTRUMENTATION =
	/\b(?:return|await|throw|typeof|void|yield|new|delete|in|instanceof|of|from|as|case|else)__rasputin/;

// Leftover bare `return __rasputinH__.leave()` must end with `;`.
const UNTERMINATED_BARE_LEAVE = /\breturn\s+__rasputin\w*\.leave\(\)(?!\s*;|\()/;

export const transformedSourceIsInvalid = (filePath: string, code: string): boolean => {
	if (GLUED_INSTRUMENTATION.test(code)) return true;
	if (UNTERMINATED_BARE_LEAVE.test(code)) return true;
	const sourceFile = ts.createSourceFile(
		filePath,
		code,
		ts.ScriptTarget.Latest,
		true,
		scriptKindFor(filePath),
	);
	if (hasInvalidLabelJump(sourceFile)) return true;
	const { diagnostics, outputText } = transpileForVerification(filePath, code);
	if (hasScanOrParseError(diagnostics)) return true;
	if (looksTyped(filePath)) return !engineAccepts(scriptBodyForEngine(outputText));
	if (engineAccepts(scriptBodyForEngine(code))) return false;
	return !engineAccepts(scriptBodyForEngine(outputText));
};
