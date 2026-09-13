/**
 * Browser function-body emitter.
 *
 * Writes class-specific enter/leave/suspend and reactive-sparse hits into the
 * shared edit model. Observe-site wraps and Vite lifecycle are not owned here.
 */
import { propertyNameIsSensitive } from '@rasputin-ai/core';
import {
	AUTOMATIC_RUNTIME_SYMBOL,
	compactRuntimeFunctionId,
	type EncodedFunctionPlan,
	encodeFunctionPlan,
} from '@rasputin-ai/recorder';
import ts from 'typescript';
import type { FunctionClassification } from './classify-function';
import {
	collectCallSite,
	collectFunctionParams,
	collectParamDestructure,
	mappedLocation,
} from './collect-instrumentation-delta';
import { type Edit, uniqueName, wrap } from './edits';
import type {
	InstrumentationManifestDelta,
	RawManifestCallSite,
	RawManifestDestructure,
	RawManifestFunction,
} from './instrumentation-manifest-delta';
import { decideAsyncInstrumentation, isAsyncFunctionLike } from './suspension-whitelist';
import { isSvelteCompilerCall, svelteGeneratedIdentifierCallees } from './svelte-generated';
import { isSvelteCompiledPath } from './svelte-module-path';
import { RASPUTIN_INSTRUMENTATION_PREAMBLE, type SourceLocationMapper } from './transform-source';

type WrapTarget = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

export type BrowserIdentity = {
	compactId: string;
	functionId: string;
	name: string;
	moduleIndex: number;
	planIndex: number;
	captureClass: FunctionClassification['captureClass'];
	line: number;
	column: number;
	filePath: string;
	siteId?: number;
};

const REACTIVE_HIT = '__rasputinR';
const REACTIVE_LEAVE = '__rasputinL';
const REACTIVE_THROW = '__rasputinT';
const REACTIVE_DONE = '__rasputinD';
const REACTIVE_REG = '__rasputinReg';
const OBSERVE_GUARD = 'globalThis.__rasputinO??=function(i,v){return v};';
const STRUCT_GUARD = 'globalThis.__rasputinK??=function(o){return o};';
const REACTIVE_GUARD =
	'globalThis.__rasputinR??=function(){return 1};globalThis.__rasputinL??=function(i,v){return v};globalThis.__rasputinT??=function(){};globalThis.__rasputinD??=function(){};globalThis.__rasputinReg??=function(){};';

const isWrapTarget = (node: ts.Node): node is WrapTarget =>
	(ts.isFunctionDeclaration(node) ||
		ts.isFunctionExpression(node) ||
		ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isGetAccessorDeclaration(node) ||
		ts.isSetAccessorDeclaration(node)) &&
	node.body !== undefined;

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

const functionBodyPrologueEnd = (body: ts.Block, sourceFile: ts.SourceFile): number => {
	let end = body.getStart(sourceFile) + 1;
	for (const statement of body.statements) {
		if (!isDirectivePrologue(statement)) break;
		end = statement.end;
	}
	return end;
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

const functionRef = (node: WrapTarget): string | undefined => {
	if (node.name && ts.isIdentifier(node.name)) {
		if (
			ts.isGetAccessorDeclaration(node) ||
			ts.isSetAccessorDeclaration(node) ||
			ts.isMethodDeclaration(node)
		) {
			return undefined;
		}
		return node.name.text;
	}
	const parent = node.parent;
	if (
		ts.isVariableDeclaration(parent) &&
		ts.isIdentifier(parent.name) &&
		parent.initializer === node
	) {
		return parent.name.text;
	}
	return undefined;
};

const matchingFunction = (
	sourceFile: ts.SourceFile,
	item: FunctionClassification,
): WrapTarget | undefined => {
	let found: WrapTarget | undefined;
	const visit = (node: ts.Node) => {
		if (found) return;
		if (isWrapTarget(node) && node.getStart(sourceFile) === item.start && node.end === item.end) {
			found = node;
			return;
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return found;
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

const REDACTED_ARG_EXPR = 'Symbol.for("rasputin.redacted.v1")';

const staticBindingKey = (name: ts.PropertyName): string | undefined => {
	if (ts.isIdentifier(name)) return name.text;
	if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
	if (ts.isNumericLiteral(name)) return name.text;
	return undefined;
};

const bindingHasSensitiveName = (name: ts.BindingName): boolean => {
	if (ts.isIdentifier(name)) return propertyNameIsSensitive(name.text);
	if (ts.isArrayBindingPattern(name)) {
		return name.elements.some(
			(element) => !ts.isOmittedExpression(element) && bindingHasSensitiveName(element.name),
		);
	}
	return name.elements.some((element) => {
		const key = element.propertyName ? staticBindingKey(element.propertyName) : undefined;
		if (key && propertyNameIsSensitive(key)) return true;
		return bindingHasSensitiveName(element.name);
	});
};

const capturedBinding = (name: ts.BindingName, sourceFile: ts.SourceFile): string => {
	if (ts.isIdentifier(name)) {
		return propertyNameIsSensitive(name.text) ? REDACTED_ARG_EXPR : name.text;
	}
	if (ts.isArrayBindingPattern(name)) {
		const values = name.elements.map((element) => {
			if (ts.isOmittedExpression(element)) return '';
			const value = capturedBinding(element.name, sourceFile);
			return element.dotDotDotToken ? `...${value}` : value;
		});
		return `[${values.join(',')}]`;
	}
	const properties = name.elements.map((element) => {
		const key = element.propertyName ? staticBindingKey(element.propertyName) : undefined;
		const sensitive =
			(key !== undefined && propertyNameIsSensitive(key)) ||
			(ts.isIdentifier(element.name) && propertyNameIsSensitive(element.name.text));
		if (element.dotDotDotToken) {
			return `...${sensitive ? REDACTED_ARG_EXPR : capturedBinding(element.name, sourceFile)}`;
		}
		if (!element.propertyName) {
			return sensitive && ts.isIdentifier(element.name)
				? `${element.name.text}:${REDACTED_ARG_EXPR}`
				: capturedBinding(element.name, sourceFile);
		}
		const printedKey = ts.isIdentifier(element.propertyName)
			? element.propertyName.text
			: element.propertyName.getText(sourceFile);
		return `${printedKey}:${sensitive ? REDACTED_ARG_EXPR : capturedBinding(element.name, sourceFile)}`;
	});
	return `{${properties.join(',')}}`;
};

const captureArgs = (node: ts.FunctionLikeDeclaration): { args: string; omitValues: boolean } => {
	const sourceFile = node.getSourceFile();
	const params = node.parameters.filter(
		(parameter) => !(ts.isIdentifier(parameter.name) && parameter.name.text === 'this'),
	);
	const reconstructable = params.every((parameter) => canReconstructBinding(parameter.name));
	const sensitive = params.some((parameter) => bindingHasSensitiveName(parameter.name));
	if (!reconstructable) {
		if (ts.isArrowFunction(node) || sensitive) {
			return {
				args: `[${Array.from({ length: params.length }, () => 'void 0').join(',')}]`,
				omitValues: true,
			};
		}
		return { args: 'arguments', omitValues: false };
	}
	if (!ts.isArrowFunction(node) && !sensitive) {
		return { args: 'arguments', omitValues: false };
	}
	const values = params.map((parameter) => {
		const value = capturedBinding(parameter.name, sourceFile);
		return parameter.dotDotDotToken ? `...${value}` : value;
	});
	return { args: `[${values.join(',')}]`, omitValues: false };
};

const walkOwnBody = (node: WrapTarget, visitNode: (candidate: ts.Node) => void) => {
	const visit = (candidate: ts.Node) => {
		if (candidate !== node && ts.isFunctionLike(candidate)) return;
		visitNode(candidate);
		ts.forEachChild(candidate, visit);
	};
	visit(node.body);
};

const collectReturnWraps = (
	node: WrapTarget,
	sourceFile: ts.SourceFile,
	handleName: string,
	edits: Edit[],
	depth: number,
) => {
	if (!ts.isBlock(node.body)) return;
	walkOwnBody(node, (candidate) => {
		if (!ts.isReturnStatement(candidate) || !candidate.expression) return;
		wrap(
			edits,
			candidate.expression.getStart(sourceFile),
			candidate.expression.end,
			`(${handleName}.leave((`,
			')))',
			depth + 1,
		);
	});
};

const collectAwaitWraps = (
	node: WrapTarget,
	sourceFile: ts.SourceFile,
	handleName: string,
	edits: Edit[],
	depth: number,
) => {
	walkOwnBody(node, (candidate) => {
		if (!ts.isAwaitExpression(candidate)) return;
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
	node: WrapTarget,
	sourceFile: ts.SourceFile,
	handleName: string,
	edits: Edit[],
	depth: number,
) => {
	walkOwnBody(node, (candidate) => {
		if (!ts.isTryStatement(candidate)) return;
		for (const block of [candidate.catchClause?.block, candidate.finallyBlock]) {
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

const collectReactiveReturnWraps = (
	node: WrapTarget,
	sourceFile: ts.SourceFile,
	siteId: number,
	edits: Edit[],
	depth: number,
) => {
	if (!ts.isBlock(node.body)) return;
	walkOwnBody(node, (candidate) => {
		if (!ts.isReturnStatement(candidate)) return;
		if (!candidate.expression) {
			edits.push({
				position: candidate.getStart(sourceFile),
				text: `return void ${REACTIVE_LEAVE}(${siteId});`,
				deleteCount: candidate.end - candidate.getStart(sourceFile),
				depth,
				width: 0,
				kind: 'replace',
			});
			return;
		}
		wrap(
			edits,
			candidate.expression.getStart(sourceFile),
			candidate.expression.end,
			`${REACTIVE_LEAVE}(${siteId},`,
			')',
			depth + 1,
		);
	});
};

const failEpilogue = (
	handleName: string,
	errorName: string,
	failArgs: string,
	restoreOnCatch: boolean,
) =>
	`}catch(${errorName}){${restoreOnCatch ? `${handleName}.resume();` : ''}${handleName}.fail(${errorName}${failArgs});throw ${errorName};}finally{${handleName}.end();}`;

const toManifestFunction = (
	item: FunctionClassification,
	node: WrapTarget | undefined,
	sourceFile: ts.SourceFile,
	asyncFunction: boolean,
	instrumented: boolean,
	mapLocation?: SourceLocationMapper,
): RawManifestFunction => {
	const plan = encodeFunctionPlan({
		filePath: item.filePath,
		name: item.name,
		line: item.line,
		column: item.column,
	});
	const { params, paramNames } = node
		? collectFunctionParams(node, sourceFile)
		: { params: [], paramNames: new Set<string>() };
	const end = node
		? mappedLocation(sourceFile, node.end, item.filePath, mapLocation)
		: { line: item.line, column: item.column };
	return {
		plan,
		functionId: item.functionId,
		filePath: item.filePath,
		name: item.name,
		startLine: item.line,
		startColumn: item.column,
		endLine: end?.line ?? item.line,
		endColumn: end?.column ?? item.column,
		params,
		paramNames,
		instrumented,
		asyncFunction,
	};
};

const collectCallerSites = (
	sourceFile: ts.SourceFile,
	classifications: FunctionClassification[],
	functions: RawManifestFunction[],
	absolutePath: string,
	mapLocation?: SourceLocationMapper,
): { callSites: RawManifestCallSite[]; destructures: RawManifestDestructure[] } => {
	const bySpan = new Map<string, RawManifestFunction>();
	const classified = new Map(
		classifications.map((item) => [`${item.start}:${item.end}`, item] as const),
	);
	const byId = new Map(functions.map((fn) => [fn.functionId, fn]));
	for (const item of classifications) {
		const fn = byId.get(item.functionId);
		if (fn) bySpan.set(`${item.start}:${item.end}`, fn);
	}
	const callSites: RawManifestCallSite[] = [];
	const destructures: RawManifestDestructure[] = [];
	const collectContext = { sourceFile, absolutePath, mapLocation };
	const svelteFile = isSvelteCompiledPath(absolutePath);
	const identifierCallees = svelteFile ? svelteGeneratedIdentifierCallees(sourceFile) : undefined;
	const visit = (node: ts.Node, caller: RawManifestFunction | undefined) => {
		if (isWrapTarget(node)) {
			const item = classified.get(`${node.getStart(sourceFile)}:${node.end}`);
			if (item) {
				const fn = bySpan.get(`${item.start}:${item.end}`);
				const next = fn && fn.instrumented !== false ? fn : caller;
				ts.forEachChild(node, (child) => visit(child, next));
				return;
			}
		}
		if (caller && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
			if (svelteFile && isSvelteCompilerCall(node, sourceFile, identifierCallees)) {
				ts.forEachChild(node, (child) => visit(child, caller));
				return;
			}
			const site = collectCallSite(node, caller, collectContext);
			if (site) callSites.push(site);
		}
		if (caller && ts.isVariableDeclaration(node)) {
			const destructure = collectParamDestructure(node, caller, collectContext);
			if (destructure) destructures.push(destructure);
		}
		ts.forEachChild(node, (child) => visit(child, caller));
	};
	visit(sourceFile, undefined);
	return { callSites, destructures };
};

const compactRegister = (
	runName: string,
	moduleIndex: number,
	plans: readonly EncodedFunctionPlan[],
) =>
	`const ${runName}=((g,k,m)=>{const e=g[k];const ok=e&&typeof e.register==="function"&&Array.isArray(e.runtimes)&&Array.isArray(e.modules);const stub={runtimes:[],modules:[],register(p,i){const d={run:(x,a,c)=>c(),enter(){return{leave(v){return v},fail(){},end(){},suspend(v){return v},resume(v){return v},run(c){return c()}}}};const n={plans:p,cell:d,moduleIndex:i??m};this.modules.push(n);const t=this.runtimes.at(-1);if(t)t.bind(n);const f=(x,a,c,l)=>d.run(x,a,c,l);f.enter=(x,a,l,n)=>d.enter(x,a,l,n);return f}};const r=ok?e:e==null?(g[k]=stub):stub;return r.register(${JSON.stringify(plans)},m)})(globalThis,Symbol.for(${JSON.stringify(AUTOMATIC_RUNTIME_SYMBOL)}),${moduleIndex});`;

export const collectBrowserFunctionEdits = (
	source: string,
	sourceFile: ts.SourceFile,
	classifications: FunctionClassification[],
	moduleIndex: number,
	reactiveIds: { value: number },
	options: {
		observe: boolean;
		struct?: boolean;
		includePlans?: boolean;
		mapLocation?: SourceLocationMapper;
	},
): {
	edits: Edit[];
	delta: InstrumentationManifestDelta;
	identities: BrowserIdentity[];
	reactiveSiteIds: number[];
} => {
	const edits: Edit[] = [];
	const functions: RawManifestFunction[] = [];
	const identities: BrowserIdentity[] = [];
	const runtimePlans: EncodedFunctionPlan[] = [];
	const reactiveSiteIds: number[] = [];
	const runName = uniqueName(source, '__rasputinRun__');
	const handleName = uniqueName(source, '__rasputinH__');
	const errorName = uniqueName(source, '__rasputinE__');
	const sampledName = uniqueName(source, '__rasputinS__');
	const valueName = uniqueName(source, '__rasputinV__');
	let planIndex = 0;
	let emittedRuntime = false;

	for (const item of classifications) {
		const node = matchingFunction(sourceFile, item);
		const asyncFunction = node ? isAsyncFunctionLike(node) : false;
		if (item.captureClass === 'skip') {
			functions.push(
				toManifestFunction(item, node, sourceFile, asyncFunction, false, options.mapLocation),
			);
			continue;
		}
		if (!node) {
			functions.push(
				toManifestFunction(item, undefined, sourceFile, asyncFunction, false, options.mapLocation),
			);
			continue;
		}
		const remember = (siteId?: number) => {
			runtimePlans[planIndex] = encodeFunctionPlan({
				filePath: item.filePath,
				name: item.name,
				line: item.line,
				column: item.column,
			});
			identities.push({
				compactId: compactRuntimeFunctionId(moduleIndex, planIndex),
				functionId: item.functionId,
				name: item.name,
				moduleIndex,
				planIndex,
				captureClass: item.captureClass,
				line: item.line,
				column: item.column,
				filePath: item.filePath,
				...(siteId === undefined ? {} : { siteId }),
			});
		};
		if (item.captureClass === 'reactive-sparse' && !isAsyncFunctionLike(node)) {
			const siteId = reactiveIds.value++;
			remember(siteId);
			const hit = `${REACTIVE_HIT}(${siteId})`;
			const leave = `${REACTIVE_LEAVE}(${siteId})`;
			const fail = `${REACTIVE_THROW}(${siteId},${errorName})`;
			const epilogue = `}catch(${errorName}){${fail};throw ${errorName};}finally{${REACTIVE_DONE}()}`;
			if (ts.isBlock(node.body)) {
				wrap(
					edits,
					node.body.getStart(sourceFile) + 1,
					node.body.end - 1,
					`;var ${sampledName}=${hit};try{`,
					`;if(!${sampledName})${leave}${epilogue}`,
					0,
				);
				collectReactiveReturnWraps(node, sourceFile, siteId, edits, 0);
			} else {
				wrap(
					edits,
					node.body.getStart(sourceFile),
					node.body.end,
					`{try{var ${sampledName}=${hit},${valueName}=`,
					`;return ${sampledName}?${valueName}:${REACTIVE_LEAVE}(${siteId},${valueName})${epilogue}}`,
					0,
				);
			}
			reactiveSiteIds.push(siteId);
			functions.push(toManifestFunction(item, node, sourceFile, false, true, options.mapLocation));
			planIndex += 1;
			continue;
		}
		const decision = isAsyncFunctionLike(node)
			? decideAsyncInstrumentation(node, sourceFile)
			: { action: 'inline' as const };
		if (decision.action === 'skip') {
			functions.push(toManifestFunction(item, node, sourceFile, true, false, options.mapLocation));
			continue;
		}
		remember();
		emittedRuntime = true;
		const structure = item.captureClass === 'structure';
		const captured = structure ? { args: 'void 0', omitValues: true } : captureArgs(node);
		const omitFlag = structure || captured.omitValues;
		const ref = functionRef(node);
		const enterCall = `${runName}.enter(${planIndex},${captured.args},${omitFlag}${ref ? `,${ref}` : ''})`;
		const failLive = structure ? captureArgs(node) : captured;
		const failArgs = `,${failLive.args}`;
		const epilogue = failEpilogue(
			handleName,
			errorName,
			failArgs,
			decision.action === 'suspend_resume',
		);
		if (ts.isBlock(node.body)) {
			const prologueAt = insertAfterSuperOrPrologue(node.body, sourceFile);
			const closeAt = node.body.end - 1;
			wrap(edits, prologueAt, closeAt, `;const ${handleName}=${enterCall};try{`, epilogue, 0);
			collectReturnWraps(node, sourceFile, handleName, edits, 0);
			if (decision.action === 'suspend_resume') {
				collectAwaitWraps(node, sourceFile, handleName, edits, 0);
				collectCatchFinallyResumes(node, sourceFile, handleName, edits, 0);
			}
		} else {
			wrap(
				edits,
				node.body.getStart(sourceFile),
				node.body.end,
				`{;const ${handleName}=${enterCall};try{return (${handleName}.leave((`,
				`)));${epilogue}}`,
				0,
			);
			if (decision.action === 'suspend_resume') {
				collectAwaitWraps(node, sourceFile, handleName, edits, 0);
			}
		}
		functions.push(
			toManifestFunction(
				item,
				node,
				sourceFile,
				isAsyncFunctionLike(node),
				true,
				options.mapLocation,
			),
		);
		planIndex += 1;
	}

	if (functions.length === 0 && !options.observe) {
		return {
			edits: [],
			delta: { functions: [], callSites: [], destructures: [] },
			identities: [],
			reactiveSiteIds: [],
		};
	}

	const insertAt = insertPositionAfterPrologue(source, sourceFile);
	const reactivePreamble =
		reactiveSiteIds.length > 0 ? `${REACTIVE_REG}([${reactiveSiteIds.join(',')}]);` : '';
	const preamble = `${RASPUTIN_INSTRUMENTATION_PREAMBLE}${options.observe ? OBSERVE_GUARD : ''}${
		options.struct ? STRUCT_GUARD : ''
	}${reactiveSiteIds.length > 0 ? REACTIVE_GUARD : ''}${emittedRuntime ? compactRegister(runName, moduleIndex, options.includePlans ? runtimePlans : []) : ''}${reactivePreamble}`;
	edits.push({
		position: insertAt,
		text: preambleInsert(source, insertAt, preamble),
		deleteCount: 0,
		depth: -1,
		width: 0,
		kind: 'replace',
	});
	const sites = collectCallerSites(
		sourceFile,
		classifications,
		functions,
		classifications[0]?.filePath ?? '',
		options.mapLocation,
	);
	return {
		edits,
		delta: { functions, callSites: sites.callSites, destructures: sites.destructures },
		identities,
		reactiveSiteIds,
	};
};
