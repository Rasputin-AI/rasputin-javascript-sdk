/**
 * Shared source transformer for every runtime adapter. Keeping event injection independent from Bun,
 * Node, and future build-tool integrations is what lets each environment produce the same execution
 * tree and keeps recorder semantics from drifting between platforms.
 */

import { basename, resolve } from 'node:path';
import type { FunctionMetricsDeclaration } from '@rasputin-ai/core';
import {
	AUTOMATIC_RUNTIME_SYMBOL,
	encodeFunctionPlan,
	withPreBodyParameterEvaluation,
} from '@rasputin-ai/recorder';
import ts from 'typescript';
import {
	collectFunctionParams,
	collectParamDestructure,
	mappedLocation,
} from './collect-instrumentation-delta';
import { applyEdits, type Edit, uniqueName, wrap } from './edits';
import {
	attachInlineSourceMap,
	type ExactTransformMap,
	exactTransformMap,
} from './exact-transform-map';
import {
	collectFunctionMetricDeclarations,
	type FunctionMetricNode,
} from './function-metric-declarations';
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

export type TransformFunctionDecision = 'instrument' | 'skip';

export type TransformSourceOptions = {
	filePath: string;
	mapLocation?: SourceLocationMapper;
	verifyTransform?: boolean;
	decideFunction?: (input: {
		node: ts.FunctionLikeDeclaration & { body: ts.ConciseBody };
		sourceFile: ts.SourceFile;
		filePath: string;
		name: string;
	}) => TransformFunctionDecision | undefined;
	/** When set, the transform also records function-metric declarations for this artifact. */
	functionMetrics?: boolean;
	/**
	 * Map every token, not just each line. Needed when this map is composed with another one, which
	 * can only keep the positions that both of them have.
	 */
	mapEveryToken?: boolean;
};

const RASPUTIN_INSTRUMENTATION_MARKER = 'rasputin.instrumented.v3';
export const RASPUTIN_INSTRUMENTATION_PREAMBLE = `/*${RASPUTIN_INSTRUMENTATION_MARKER}*/`;

/**
 * Bundlers strip that comment, but keep the name under which instrumented code finds the SDK. A bundle
 * holds that name when the bundler plugin instrumented it, or when the SDK itself was bundled into it.
 * Either way, instrumenting it again would record every call twice or recurse into the SDK.
 */
export const sourceIsRasputinInstrumented = (source: string): boolean =>
	source.includes(RASPUTIN_INSTRUMENTATION_PREAMBLE) || source.includes(AUTOMATIC_RUNTIME_SYMBOL);

export type TransformedSource = {
	code: string;
	delta: InstrumentationManifestDelta;
	map?: ExactTransformMap;
	declarations?: FunctionMetricsDeclaration[];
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

/**
 * The setup is a function declaration so that it is hoisted along with the module's own functions. In
 * a circular import one of those can run before the module body, while a `const` is still unusable.
 * The cache is a `var` without a value, so reaching its declaration later does not reset it.
 */
const modulePreamble = (
	runName: string,
	cacheName: string,
	plansName: string,
	plansJson: string,
) => {
	const register = `((g,k)=>{const r=g[k]??(g[k]={runtimes:[],modules:[],register(p){const d={run:(i,a,c)=>c(),enter(){return{leave(v){return v},fail(){},end(){},suspend(v){return v},resume(v){return v},run(c){return c()}}}};const m={plans:p,cell:d};this.modules.push(m);const n=this.runtimes.at(-1);if(n)n.bind(m);const f=(i,a,c,l)=>d.run(i,a,c,l);f.enter=(i,a,l)=>d.enter(i,a,l);return f}});return r.register(${plansName})})(globalThis,Symbol.for(${JSON.stringify(AUTOMATIC_RUNTIME_SYMBOL)}))`;

	return `${RASPUTIN_INSTRUMENTATION_PREAMBLE}var ${cacheName};function ${runName}(){if(!${cacheName}){const ${plansName}=${plansJson};${cacheName}=${register}}return ${cacheName}}`;
};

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
		params,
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
	const cacheName = uniqueName(source, '__rasputinCache__');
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

	const identityNodes: FunctionMetricNode[] = [];

	const rememberIdentity = (node: CollectableFunction, collected: RawManifestFunction) => {
		identityNodes.push({ node, runtimeId: collected.functionId });
	};

	const withDeclarations = (result: TransformedSource): TransformedSource => {
		if (!options.functionMetrics) return result;

		if (identityNodes.length === 0) return { ...result, declarations: [] };

		const declarations = collectFunctionMetricDeclarations({
			sourceFile,
			filePath: options.filePath,
			functions: identityNodes,
			originalAst: !options.mapLocation,
			mapLocation: options.mapLocation,
		});

		const byId = new Map(declarations.map((declaration) => [declaration.runtime_id, declaration]));
		for (const fn of result.delta.functions) {
			fn.metricsDeclaration = byId.get(fn.functionId);
		}

		return { ...result, declarations };
	};

	const skipFunction = (
		node: CollectableFunction,
		collected: RawManifestFunction,
		reason: RawManifestFunction['skipReason'],
	) => {
		collected.instrumented = false;
		collected.skipReason = reason;
		delta.functions.push(collected);
		rememberIdentity(node, collected);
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
				skipFunction(node as CollectableFunction, collected, 'unsupported_async_generator');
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
			if (collected)
				skipFunction(node as CollectableFunction, collected, 'unsupported_sync_generator');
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
			if (collected)
				skipFunction(node as CollectableFunction, collected, 'unsupported_constructor');
			ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
			return;
		}

		if (isSupportedFunction(node)) {
			const collected = collectWrappedFunction(node, sourceFile, absolutePath, options.mapLocation);
			if (!collected) {
				ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
				return;
			}
			if (
				options.decideFunction?.({
					node,
					sourceFile,
					filePath: options.filePath,
					name: collected.name,
				}) === 'skip'
			) {
				ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
				return;
			}
			const asyncFunction = isAsyncFunctionLike(node);
			collected.asyncFunction = asyncFunction;
			const decision = asyncFunction
				? decideAsyncInstrumentation(node, sourceFile)
				: { action: 'inline' as const };
			if (decision.action === 'skip') {
				skipFunction(node, collected, decision.reason);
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
			rememberIdentity(node, collected);
			ts.forEachChild(node, (child) => visit(child, collected, depth + 1));
			return;
		}

		if (caller && ts.isVariableDeclaration(node)) {
			const destructure = collectParamDestructure(node, caller, collectContext);
			if (destructure) delta.destructures.push(destructure);
		}

		ts.forEachChild(node, (child) => visit(child, caller, depth + 1));
	};
	visit(sourceFile, undefined, 0);
	if (pending.length === 0) {
		return delta.functions.length > 0 ? withDeclarations({ code: source, delta }) : undefined;
	}

	for (const [planIndex, entry] of pending.entries()) {
		const captured = ts.isArrowFunction(entry.node)
			? arrowArgsCapture(entry.node)
			: { args: 'arguments', omitValues: false };
		const omitArg = captured.omitValues ? ',true' : '';
		const enterCall = `${runName}().enter(${planIndex},${captured.args}${omitArg})`;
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
				cacheName,
				plansName,
				JSON.stringify(pending.map((entry) => entry.collected.plan)),
			),
		),
		deleteCount: 0,
		depth: -1,
		width: 0,
		kind: 'replace',
	});
	const transformed = applyEdits(source, edits);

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
		return withDeclarations({ code: source, delta });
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
	return withDeclarations({
		code: attachInlineSourceMap(
			source,
			transformed,
			options.filePath,
			edits,
			basename,
			options.mapEveryToken,
		),
		delta,
		map: exactTransformMap(
			source,
			transformed,
			basename(options.filePath),
			edits,
			options.mapEveryToken,
		),
	});
};
