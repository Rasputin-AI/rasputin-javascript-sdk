/**
 * Shared source transformer for every runtime adapter. Keeping event injection independent from Bun,
 * Node, and future build-tool integrations is what lets each environment produce the same execution
 * tree and keeps recorder semantics from drifting between platforms.
 */

import { basename, resolve } from 'node:path';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import ts from 'typescript';
import { AUTOMATIC_RUNTIME_SYMBOL } from '../execution-recorder/automatic-runtime';
import {
	encodeFunctionPlan,
	withPreBodyParameterEvaluation,
} from '../execution-recorder/function-plan';
import {
	collectCallSite,
	collectFunctionParams,
	collectParamDestructure,
	mappedLocation,
} from './collect-instrumentation-delta';
import type {
	InstrumentationManifestDelta,
	RawManifestFunction,
} from './instrumentation-manifest-delta';
import { functionHasPreBodyParameterEvaluation } from './parameter-initializer-may-run-code';
import {
	decideAsyncInstrumentation,
	isAsyncFunctionLike,
	isAsyncGeneratorLike,
	isSyncGeneratorLike,
} from './suspension-whitelist';
import { instrumentationTreesAreIsomorphic } from './verify-instrumentation-isomorphism';
import { transformedSourceIsInvalid } from './verify-transformed-source';

type EditKind = 'replace' | 'open' | 'close';

type Edit = {
	position: number;
	text: string;
	deleteCount: number;
	depth: number;
	width: number;
	kind: EditKind;
};

const isIdentContinue = (code: number) =>
	(code >= 48 && code <= 57) ||
	(code >= 65 && code <= 90) ||
	(code >= 97 && code <= 122) ||
	code === 36 ||
	code === 95;

const isIdentStart = (code: number) =>
	(code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95;

const separateFromPreviousToken = (source: string, position: number, text: string): string => {
	if (position <= 0 || text.length === 0) return text;
	if (isIdentContinue(source.charCodeAt(position - 1)) && isIdentStart(text.charCodeAt(0))) {
		return ` ${text}`;
	}
	return text;
};

export type TransformSourceOptions = {
	filePath: string;
	mapLocation?: SourceLocationMapper;
	verifyTransform?: boolean;
};

export const RASPUTIN_INSTRUMENTATION_MARKER = 'rasputin.instrumented.v3';
export const RASPUTIN_INSTRUMENTATION_PREAMBLE = `/*${RASPUTIN_INSTRUMENTATION_MARKER}*/`;

export const sourceIsRasputinInstrumented = (source: string): boolean =>
	source.includes(RASPUTIN_INSTRUMENTATION_PREAMBLE);

export type TransformedSource = {
	code: string;
	delta: InstrumentationManifestDelta;
};

const alreadyInstrumentedResult = (source: string): TransformedSource => ({
	code: source,
	delta: { functions: [], callSites: [], destructures: [], alreadyInstrumented: true },
});

export type SourceLocation = {
	filePath: string;
	line: number;
	column: number;
};

export type SourceLocationMapper = (location: SourceLocation) => SourceLocation | undefined;

const scriptKindFor = (filePath: string): ts.ScriptKind => {
	if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
	if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
	if (/\.[cm]?ts$/i.test(filePath)) return ts.ScriptKind.TS;
	return ts.ScriptKind.JS;
};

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

type CollectableFunction = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

const functionLocationPosition = (node: CollectableFunction, sourceFile: ts.SourceFile) => {
	if (node.name) return node.name.getStart(sourceFile);
	const parent = node.parent;
	if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.name) {
		return parent.name.getStart(sourceFile);
	}
	return node.getStart(sourceFile);
};

const functionBodyPrologueEnd = (body: ts.Block, sourceFile: ts.SourceFile): number => {
	let end = body.getStart(sourceFile) + 1;
	for (const statement of body.statements) {
		if (!isDirectivePrologue(statement)) break;
		end = statement.end;
	}
	return end;
};

const isStaticPropertyName = (name: ts.PropertyName): boolean =>
	ts.isIdentifier(name) ||
	ts.isStringLiteral(name) ||
	ts.isNoSubstitutionTemplateLiteral(name) ||
	ts.isNumericLiteral(name);

const canReconstructBinding = (name: ts.BindingName): boolean => {
	if (ts.isIdentifier(name)) return true;
	if (ts.isArrayBindingPattern(name)) {
		return name.elements.every(
			(element) => ts.isOmittedExpression(element) || canReconstructBinding(element.name),
		);
	}
	return name.elements.every((element) => {
		if (element.propertyName && !isStaticPropertyName(element.propertyName)) return false;
		return canReconstructBinding(element.name);
	});
};

const bindingValue = (name: ts.BindingName, sourceFile: ts.SourceFile): string => {
	if (ts.isIdentifier(name)) return name.text;
	if (ts.isArrayBindingPattern(name)) {
		const values = name.elements.map((element) => {
			if (ts.isOmittedExpression(element)) return '';
			const value = bindingValue(element.name, sourceFile);
			return element.dotDotDotToken ? `...${value}` : value;
		});
		return `[${values.join(',')}]`;
	}
	const properties = name.elements.map((element) => {
		const value = bindingValue(element.name, sourceFile);
		if (element.dotDotDotToken) return `...${value}`;
		if (!element.propertyName) return value;
		const key = ts.isIdentifier(element.propertyName)
			? element.propertyName.text
			: element.propertyName.getText(sourceFile);
		return `${key}:${value}`;
	});
	return `{${properties.join(',')}}`;
};

const arrowArgsCapture = (node: ts.ArrowFunction): { args: string; omitValues: boolean } => {
	const sourceFile = node.getSourceFile();
	const params = node.parameters.filter(
		(parameter) => !(ts.isIdentifier(parameter.name) && parameter.name.text === 'this'),
	);
	// Computed keys would re-run if copied into the enter literal.
	if (!params.every((parameter) => canReconstructBinding(parameter.name))) {
		return {
			args: `[${Array.from({ length: params.length }, () => 'void 0').join(',')}]`,
			omitValues: true,
		};
	}
	const values = params.map((parameter) => {
		const value = bindingValue(parameter.name, sourceFile);
		return parameter.dotDotDotToken ? `...${value}` : value;
	});
	return { args: `[${values.join(',')}]`, omitValues: false };
};

type SupportedFunction =
	| ts.FunctionDeclaration
	| ts.FunctionExpression
	| ts.ArrowFunction
	| ts.MethodDeclaration
	| ts.GetAccessorDeclaration
	| ts.SetAccessorDeclaration;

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

const uniqueName = (source: string, base: string) => {
	let name = base;
	while (source.includes(name)) name += '_';
	return name;
};

const isDirectivePrologue = (statement: ts.Statement): boolean =>
	ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);

const insertPositionAfterPrologue = (source: string, sourceFile: ts.SourceFile): number => {
	const shebangEnd = source.startsWith('#!') ? source.indexOf('\n') + 1 : 0;
	let end = shebangEnd;
	for (const statement of sourceFile.statements) {
		if (!isDirectivePrologue(statement)) break;
		end = statement.end;
	}
	return end;
};

const preambleInsert = (source: string, position: number, preamble: string): string => {
	if (position <= 0) return preamble;
	const previous = source[position - 1];
	return previous === ';' || previous === '\n' || previous === '\r' ? preamble : `;${preamble}`;
};

const modulePreamble = (runName: string, plansName: string, plansJson: string) =>
	`${RASPUTIN_INSTRUMENTATION_PREAMBLE}const ${plansName}=${plansJson};const ${runName}=((g,k)=>{const r=g[k]??(g[k]={runtimes:[],modules:[],register(p){const d={run:(i,a,c)=>c(),enter(){return{leave(v){return v},fail(){},end(){},suspend(v){return v},resume(v){return v},run(c){return c()}}}};const m={plans:p,cell:d};this.modules.push(m);const n=this.runtimes.at(-1);if(n)n.bind(m);const f=(i,a,c,l)=>d.run(i,a,c,l);f.enter=(i,a,l)=>d.enter(i,a,l);return f}});return r.register(${plansName})})(globalThis,Symbol.for(${JSON.stringify(AUTOMATIC_RUNTIME_SYMBOL)}));`;

const collectWrappedFunction = (
	node: CollectableFunction,
	sourceFile: ts.SourceFile,
	absolutePath: string,
	mapLocation?: SourceLocationMapper,
): RawManifestFunction | undefined => {
	const start = mappedLocation(
		sourceFile,
		functionLocationPosition(node, sourceFile),
		absolutePath,
		mapLocation,
	);
	if (!start) return undefined;
	const end = mappedLocation(sourceFile, node.end, absolutePath, mapLocation) ?? start;
	const name = functionName(node, sourceFile).replace(/@\d+:\d+$/, '');
	const { params, paramNames } = collectFunctionParams(node, sourceFile);
	const plan = encodeFunctionPlan({
		filePath: start.filePath,
		name,
		line: start.line,
		column: start.column,
	});
	return {
		plan,
		functionId: plan[0],
		filePath: start.filePath,
		name,
		startLine: start.line,
		startColumn: start.column,
		endLine: end.line,
		endColumn: end.column,
		params,
		paramNames,
		instrumented: true,
	};
};

const wrap = (
	edits: Edit[],
	start: number,
	end: number,
	open: string,
	close: string,
	depth: number,
) => {
	const width = Math.max(0, end - start);
	edits.push({ position: start, text: open, deleteCount: 0, depth, width, kind: 'open' });
	edits.push({ position: end, text: close, deleteCount: 0, depth, width, kind: 'close' });
};

const compareEdits = (left: Edit, right: Edit): number => {
	if (left.position !== right.position) return right.position - left.position;
	if (left.kind !== right.kind) {
		const rank = { replace: 0, close: 1, open: 2 } as const;
		return rank[left.kind] - rank[right.kind];
	}
	if (left.kind === 'close') {
		if (left.width !== right.width) return right.width - left.width;
		return left.depth - right.depth;
	}
	if (left.kind === 'open') {
		if (left.width !== right.width) return left.width - right.width;
		return right.depth - left.depth;
	}
	return 0;
};

const VLQ_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const encodeVlq = (value: number): string => {
	let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
	let encoded = '';
	do {
		let digit = vlq & 31;
		vlq >>>= 5;
		if (vlq > 0) digit |= 32;
		encoded += VLQ_ALPHABET[digit];
	} while (vlq > 0);
	return encoded;
};

const SOURCEMAP_COMMENT =
	/(?:\/\/[#@][ \t]*sourceMappingURL=([^\s'"]+)|\/\*[#@][ \t]*sourceMappingURL=([^\s*'"]+)[ \t]*\*\/)\s*$/;

const decodeInlineSourceMap = (url: string): string | undefined => {
	const base64 = /^data:application\/json(?:;charset=[^;,]+)?;base64,(.+)$/i.exec(url);
	if (base64?.[1]) {
		try {
			return Buffer.from(base64[1], 'base64').toString('utf8');
		} catch {
			return undefined;
		}
	}
	const raw = /^data:application\/json(?:;charset=[^;,]+)?,(.+)$/i.exec(url);
	if (!raw?.[1]) return undefined;
	try {
		return decodeURIComponent(raw[1]);
	} catch {
		return undefined;
	}
};

const upstreamTraceMap = (original: string): TraceMap | undefined => {
	const match = SOURCEMAP_COMMENT.exec(original);
	const url = match?.[1] ?? match?.[2];
	if (!url) return undefined;
	const payload = url.startsWith('data:') ? decodeInlineSourceMap(url) : undefined;
	if (!payload) return undefined;
	try {
		return new TraceMap(payload);
	} catch {
		return undefined;
	}
};

const lineStartsOf = (text: string): number[] => {
	const starts = [0];
	for (let index = 0; index < text.length; index++) {
		if (text[index] === '\n') starts.push(index + 1);
	}
	return starts;
};

const positionAt = (starts: number[], offset: number): { line: number; column: number } => {
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if ((starts[mid] ?? 0) <= offset) low = mid;
		else high = mid - 1;
	}
	return { line: low, column: offset - (starts[low] ?? 0) };
};

const sortedEdits = (edits: readonly Edit[]): Edit[] => [...edits].sort(compareEdits);

const originalOffsetToGenerated = (originalOffset: number, edits: readonly Edit[]): number => {
	let generated = originalOffset;
	for (const edit of edits) {
		const delta = edit.text.length - edit.deleteCount;
		if (originalOffset >= edit.position + edit.deleteCount) generated += delta;
		else if (originalOffset >= edit.position) generated = edit.position + edit.text.length;
	}
	return generated;
};

const mappingOffsets = (original: string, edits: readonly Edit[]): number[] => {
	const offsets = new Set<number>([0, original.length]);
	for (const start of lineStartsOf(original)) offsets.add(start);
	for (const edit of edits) {
		offsets.add(edit.position);
		offsets.add(edit.position + edit.deleteCount);
	}
	return [...offsets]
		.filter((offset) => offset >= 0 && offset <= original.length)
		.sort((left, right) => left - right);
};

const encodeColumnMappings = (
	original: string,
	generated: string,
	file: string,
	edits: readonly Edit[],
): {
	sources: string[];
	mappings: string;
} => {
	const upstream = upstreamTraceMap(original);
	const sources = (
		upstream?.sources.filter((source): source is string => Boolean(source)) ?? [file]
	).filter((source, index, all) => all.indexOf(source) === index);
	if (sources.length === 0) sources.push(file);
	const applied = sortedEdits(edits);
	const originalStarts = lineStartsOf(original);
	const generatedStarts = lineStartsOf(generated);
	const pointsByLine: Array<
		Array<{
			generatedColumn: number;
			sourceIndex: number;
			originalLine: number;
			originalColumn: number;
		}>
	> = Array.from({ length: generatedStarts.length }, () => []);
	const seen = new Set<string>();
	for (const originalOffset of mappingOffsets(original, edits)) {
		const generatedOffset = Math.min(
			originalOffsetToGenerated(originalOffset, applied),
			generated.length,
		);
		const originalPosition = positionAt(originalStarts, originalOffset);
		const generatedPosition = positionAt(generatedStarts, generatedOffset);
		let sourceIndex = 0;
		let mappedLine = originalPosition.line;
		let mappedColumn = originalPosition.column;
		if (upstream) {
			const mapped = originalPositionFor(upstream, {
				line: originalPosition.line + 1,
				column: originalPosition.column,
			});
			if (mapped.source && mapped.line != null && mapped.column != null) {
				const index = sources.indexOf(mapped.source);
				sourceIndex = index >= 0 ? index : 0;
				mappedLine = mapped.line - 1;
				mappedColumn = mapped.column;
			}
		}
		const key = `${generatedPosition.line}:${generatedPosition.column}`;
		if (seen.has(key)) continue;
		seen.add(key);
		pointsByLine[generatedPosition.line]?.push({
			generatedColumn: generatedPosition.column,
			sourceIndex,
			originalLine: mappedLine,
			originalColumn: mappedColumn,
		});
	}
	const lines = pointsByLine.map((segments) => {
		segments.sort((left, right) => left.generatedColumn - right.generatedColumn);
		let lastGeneratedColumn = 0;
		let lastSourceIndex = 0;
		let lastOriginalLine = 0;
		let lastOriginalColumn = 0;
		return segments
			.map((point) => {
				const encoded = `${encodeVlq(point.generatedColumn - lastGeneratedColumn)}${encodeVlq(point.sourceIndex - lastSourceIndex)}${encodeVlq(point.originalLine - lastOriginalLine)}${encodeVlq(point.originalColumn - lastOriginalColumn)}`;
				lastGeneratedColumn = point.generatedColumn;
				lastSourceIndex = point.sourceIndex;
				lastOriginalLine = point.originalLine;
				lastOriginalColumn = point.originalColumn;
				return encoded;
			})
			.join(',');
	});
	return { sources, mappings: lines.join(';') };
};

const attachInlineSourceMap = (
	original: string,
	generated: string,
	filePath: string,
	edits: readonly Edit[],
): string => {
	const file = basename(filePath);
	const withoutUpstream = generated.replace(SOURCEMAP_COMMENT, '');
	const { sources, mappings } = encodeColumnMappings(original, withoutUpstream, file, edits);
	const comment = `/*# sourceMappingURL=data:application/json;base64,${Buffer.from(
		JSON.stringify({ version: 3, file, sources, mappings }),
	).toString('base64')} */`;
	return withoutUpstream.endsWith('\n')
		? `${withoutUpstream.slice(0, -1)}${comment}\n`
		: `${withoutUpstream}${comment}`;
};

const insertAfterSuperOrPrologue = (body: ts.Block, sourceFile: ts.SourceFile): number => {
	const end = functionBodyPrologueEnd(body, sourceFile);
	for (const statement of body.statements) {
		if (isDirectivePrologue(statement)) continue;
		if (
			ts.isExpressionStatement(statement) &&
			ts.isCallExpression(statement.expression) &&
			statement.expression.expression.kind === ts.SyntaxKind.SuperKeyword
		) {
			return statement.end;
		}
		break;
	}
	return end;
};

const failEpilogue = (
	handleName: string,
	errorName: string,
	args: string,
	restoreOnCatch: boolean,
) =>
	`}catch(${errorName}){${restoreOnCatch ? `${handleName}.resume();` : ''}${handleName}.fail(${errorName},${args});throw ${errorName};}finally{${handleName}.end();}`;

const walkOwnBody = (node: SupportedFunction, visitNode: (candidate: ts.Node) => void) => {
	if (!node.body) return;
	const visit = (candidate: ts.Node) => {
		if (candidate !== node && ts.isFunctionLike(candidate)) return;
		visitNode(candidate);
		ts.forEachChild(candidate, visit);
	};
	visit(node.body);
};

const collectAwaitWraps = (
	node: SupportedFunction,
	sourceFile: ts.SourceFile,
	handleName: string,
	edits: Edit[],
	depth: number,
) => {
	walkOwnBody(node, (candidate) => {
		if (!ts.isAwaitExpression(candidate)) return;
		// Deeper than the function/leave wraps so `=> await x` and `return await x` nest outside-in.
		wrap(
			edits,
			candidate.expression.getStart(sourceFile),
			candidate.expression.end,
			`${handleName}.suspend(`,
			')',
			depth + 3,
		);
		wrap(
			edits,
			candidate.getStart(sourceFile),
			candidate.end,
			`${handleName}.resume(`,
			')',
			depth + 2,
		);
	});
};

const collectCatchFinallyResumes = (
	node: SupportedFunction,
	sourceFile: ts.SourceFile,
	handleName: string,
	edits: Edit[],
	depth: number,
) => {
	walkOwnBody(node, (candidate) => {
		if (!ts.isTryStatement(candidate)) return;
		const blocks = [candidate.catchClause?.block, candidate.finallyBlock];
		for (const block of blocks) {
			if (!block) continue;
			edits.push({
				position: block.getStart(sourceFile) + 1,
				text: `${handleName}.resume();`,
				deleteCount: 0,
				depth,
				width: 0,
				kind: 'replace',
			});
		}
	});
};

const collectReturnWraps = (
	node: SupportedFunction,
	sourceFile: ts.SourceFile,
	handleName: string,
	edits: Edit[],
	depth: number,
) => {
	if (!node.body || !ts.isBlock(node.body)) return;
	const visit = (candidate: ts.Node, at: number) => {
		if (candidate !== node && ts.isFunctionLike(candidate)) return;
		if (ts.isReturnStatement(candidate) && candidate.expression) {
			const expression = candidate.expression;
			wrap(
				edits,
				expression.getStart(sourceFile),
				expression.end,
				`(${handleName}.leave((`,
				')))',
				at,
			);
			return;
		}
		ts.forEachChild(candidate, (child) => visit(child, at + 1));
	};
	visit(node.body, depth + 1);
};

/** Add low-overhead function-boundary hooks while preserving the customer's source lines. */
export const transformSource = (
	source: string,
	options: TransformSourceOptions,
): TransformedSource | undefined => {
	if (source.includes('@rasputin-ignore-file')) return undefined;
	if (sourceIsRasputinInstrumented(source)) return alreadyInstrumentedResult(source);
	const sourceFile = ts.createSourceFile(
		options.filePath,
		source,
		ts.ScriptTarget.Latest,
		true,
		scriptKindFor(options.filePath),
	);
	const runName = uniqueName(source, '__rasputinRun__');
	const plansName = uniqueName(source, '__rasputinPlans__');
	const handleName = uniqueName(source, '__rasputinH__');
	const errorName = uniqueName(source, '__rasputinE__');
	const absolutePath = resolve(options.filePath);
	const edits: Edit[] = [];
	const delta: InstrumentationManifestDelta = {
		functions: [],
		callSites: [],
		destructures: [],
	};
	const collectContext = {
		sourceFile,
		mapLocation: options.mapLocation,
		absolutePath,
	};
	const pending: Array<{
		node: SupportedFunction & { body: ts.ConciseBody };
		collected: RawManifestFunction;
		depth: number;
		suspendResume: boolean;
	}> = [];

	const skipFunction = (
		collected: RawManifestFunction,
		reason: RawManifestFunction['skipReason'],
	) => {
		collected.instrumented = false;
		collected.skipReason = reason;
		delta.functions.push(collected);
		if (process.env.RASPUTIN_DEBUG === '1') {
			console.info(
				`[rasputin] skipped instrumentation for ${collected.name} in ${options.filePath}: ${reason}`,
			);
		}
	};

	const visit = (node: ts.Node, caller: RawManifestFunction | undefined, depth: number) => {
		if (isAsyncGeneratorLike(node) && node.body) {
			const collected = collectWrappedFunction(
				node as CollectableFunction,
				sourceFile,
				absolutePath,
				options.mapLocation,
			);
			if (collected) {
				collected.asyncFunction = true;
				skipFunction(collected, 'unsupported_async_generator');
			}
			ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
			return;
		}

		if (isSyncGeneratorLike(node) && node.body) {
			const collected = collectWrappedFunction(
				node as CollectableFunction,
				sourceFile,
				absolutePath,
				options.mapLocation,
			);
			if (collected) skipFunction(collected, 'unsupported_sync_generator');
			ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
			return;
		}

		if (ts.isConstructorDeclaration(node) && node.body) {
			const collected = collectWrappedFunction(
				node as CollectableFunction,
				sourceFile,
				absolutePath,
				options.mapLocation,
			);
			if (collected) skipFunction(collected, 'unsupported_constructor');
			ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
			return;
		}

		if (isSupportedFunction(node)) {
			const collected = collectWrappedFunction(node, sourceFile, absolutePath, options.mapLocation);
			if (!collected) {
				ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
				return;
			}
			const asyncFunction = isAsyncFunctionLike(node);
			collected.asyncFunction = asyncFunction;
			const decision = asyncFunction
				? decideAsyncInstrumentation(node, sourceFile)
				: { action: 'inline' as const };
			if (decision.action === 'skip') {
				skipFunction(collected, decision.reason);
				ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
				return;
			}
			if (functionHasPreBodyParameterEvaluation(node)) {
				collected.plan = withPreBodyParameterEvaluation(collected.plan);
			}
			pending.push({
				node,
				collected,
				depth,
				suspendResume: decision.action === 'suspend_resume',
			});
			delta.functions.push(collected);
			ts.forEachChild(node, (child) => visit(child, collected, depth + 1));
			return;
		}

		if (caller && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
			const site = collectCallSite(node, caller, collectContext);
			if (site) delta.callSites.push(site);
		}

		if (caller && ts.isVariableDeclaration(node)) {
			const destructure = collectParamDestructure(node, caller, collectContext);
			if (destructure) delta.destructures.push(destructure);
		}

		ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
	};
	visit(sourceFile, undefined, 0);
	if (pending.length === 0) {
		return delta.functions.length > 0 ? { code: source, delta } : undefined;
	}

	for (const [planIndex, entry] of pending.entries()) {
		const captured = ts.isArrowFunction(entry.node)
			? arrowArgsCapture(entry.node)
			: { args: 'arguments', omitValues: false };
		const omitArg = captured.omitValues ? ',true' : '';
		const enterCall = `${runName}.enter(${planIndex},${captured.args}${omitArg})`;
		const epilogue = failEpilogue(handleName, errorName, captured.args, entry.suspendResume);
		if (ts.isBlock(entry.node.body)) {
			const prologueAt = insertAfterSuperOrPrologue(entry.node.body, sourceFile);
			const closeAt = entry.node.body.end - 1;
			wrap(
				edits,
				prologueAt,
				closeAt,
				`;const ${handleName}=${enterCall};try{`,
				epilogue,
				entry.depth,
			);
			collectReturnWraps(entry.node, sourceFile, handleName, edits, entry.depth);
			if (entry.suspendResume) {
				collectAwaitWraps(entry.node, sourceFile, handleName, edits, entry.depth);
				collectCatchFinallyResumes(entry.node, sourceFile, handleName, edits, entry.depth);
			}
		} else if (entry.suspendResume) {
			wrap(
				edits,
				entry.node.body.getStart(sourceFile),
				entry.node.body.end,
				`{;const ${handleName}=${enterCall};try{return (${handleName}.leave((`,
				`)));${epilogue}}`,
				entry.depth,
			);
			collectAwaitWraps(entry.node, sourceFile, handleName, edits, entry.depth);
		} else {
			wrap(
				edits,
				entry.node.body.getStart(sourceFile),
				entry.node.body.end,
				`{;const ${handleName}=${enterCall};try{return (${handleName}.leave((`,
				`)));${epilogue}}`,
				entry.depth,
			);
		}
	}

	const insertAt = insertPositionAfterPrologue(source, sourceFile);
	edits.push({
		position: insertAt,
		text: preambleInsert(
			source,
			insertAt,
			modulePreamble(
				runName,
				plansName,
				JSON.stringify(pending.map((entry) => entry.collected.plan)),
			),
		),
		deleteCount: 0,
		depth: -1,
		width: 0,
		kind: 'replace',
	});
	edits.sort(compareEdits);
	let transformed = source;
	for (const edit of edits) {
		const text = separateFromPreviousToken(transformed, edit.position, edit.text);
		transformed = `${transformed.slice(0, edit.position)}${text}${transformed.slice(edit.position + edit.deleteCount)}`;
	}

	const verify = options.verifyTransform ?? true;
	const refuseTransformed = () => {
		for (const entry of pending) {
			entry.collected.instrumented = false;
			entry.collected.skipReason = 'verification_failed';
		}
		if (process.env.RASPUTIN_DEBUG === '1') {
			console.info(
				`[rasputin] skipped instrumentation for ${options.filePath}: verification_failed`,
			);
		}
		return { code: source, delta } satisfies TransformedSource;
	};

	if (verify && transformedSourceIsInvalid(options.filePath, transformed)) {
		if (transformedSourceIsInvalid(options.filePath, source)) {
			if (process.env.RASPUTIN_DEBUG === '1') {
				console.info(
					`[rasputin] skipped instrumentation for ${options.filePath}: transformed source failed verification`,
				);
			}
			return undefined;
		}
		return refuseTransformed();
	}
	if (verify && !instrumentationTreesAreIsomorphic(options.filePath, source, transformed)) {
		return refuseTransformed();
	}
	return { code: attachInlineSourceMap(source, transformed, options.filePath, edits), delta };
};
