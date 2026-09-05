/**
 * Shared source transformer for every runtime adapter. Keeping event injection independent from Bun,
 * Node, and future build-tool integrations is what lets each environment produce the same execution
 * tree and keeps recorder semantics from drifting between platforms.
 */
import { resolve } from 'node:path';
import ts from 'typescript';
import { AUTOMATIC_RUNTIME_SYMBOL } from '../execution-recorder/automatic-runtime';
import { encodeFunctionPlan } from '../execution-recorder/function-plan';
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

type Edit = { position: number; text: string; order: number };

export type TransformSourceOptions = {
	filePath: string;
	mapLocation?: SourceLocationMapper;
};

export type TransformedSource = {
	code: string;
	delta: InstrumentationManifestDelta;
};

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
	if (node.name) return node.name.getText(sourceFile).replace(/^['"]|['"]$/g, '');
	const parent = node.parent;
	if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
	if (ts.isPropertyAssignment(parent)) return parent.name.getText(sourceFile);
	if (ts.isPropertyDeclaration(parent) && parent.name) return parent.name.getText(sourceFile);
	const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
	return `anonymous@${location.line + 1}:${location.character + 1}`;
};

const functionLocationPosition = (node: SupportedFunction, sourceFile: ts.SourceFile) => {
	if (node.name) return node.name.getStart(sourceFile);
	const parent = node.parent;
	if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.name) {
		return parent.name.getStart(sourceFile);
	}
	return node.getStart(sourceFile);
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
		if (element.propertyName) return `${element.propertyName.getText(sourceFile)}:${value}`;
		return value;
	});
	return `{${properties.join(',')}}`;
};

const arrowArguments = (node: ts.ArrowFunction) => {
	const values = node.parameters.flatMap((parameter) => {
		if (ts.isIdentifier(parameter.name) && parameter.name.text === 'this') return [];
		const value = bindingValue(parameter.name, node.getSourceFile());
		return [parameter.dotDotDotToken ? `...${value}` : value];
	});
	return `[${values.join(',')}]`;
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
	`const ${plansName}=${plansJson};const ${runName}=((g,k)=>{const r=g[k]??(g[k]={runtimes:[],modules:[],register(p){const d={run:(i,a,c)=>c()};const m={plans:p,cell:d};this.modules.push(m);const n=this.runtimes.at(-1);if(n)n.bind(m);return(i,a,c)=>d.run(i,a,c)}});return r.register(${plansName})})(globalThis,Symbol.for(${JSON.stringify(AUTOMATIC_RUNTIME_SYMBOL)}));`;

const collectWrappedFunction = (
	node: SupportedFunction & { body: ts.ConciseBody },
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
	};
};

/** Add low-overhead function-boundary hooks while preserving the customer's source lines. */
export const transformSource = (
	source: string,
	options: TransformSourceOptions,
): TransformedSource | undefined => {
	if (source.includes('@rasputin-ignore-file')) return undefined;
	const sourceFile = ts.createSourceFile(
		options.filePath,
		source,
		ts.ScriptTarget.Latest,
		true,
		scriptKindFor(options.filePath),
	);
	const runName = uniqueName(source, '__rasputinRun__');
	const plansName = uniqueName(source, '__rasputinPlans__');
	const absolutePath = resolve(options.filePath);
	const edits: Edit[] = [];
	let order = 0;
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

	const visit = (node: ts.Node, caller?: RawManifestFunction) => {
		if (isSupportedFunction(node)) {
			const collected = collectWrappedFunction(node, sourceFile, absolutePath, options.mapLocation);
			if (!collected) {
				ts.forEachChild(node, (child) => visit(child, caller));
				return;
			}
			const planIndex = delta.functions.length;
			delta.functions.push(collected);
			const args = ts.isArrowFunction(node) ? arrowArguments(node) : 'arguments';
			const asyncCallback = node.modifiers?.some(
				(modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
			)
				? 'async '
				: '';
			if (ts.isBlock(node.body)) {
				edits.push({
					position: node.body.getStart(sourceFile) + 1,
					text: `return ${runName}(${planIndex},${args},${asyncCallback}()=>{`,
					order: order++,
				});
				edits.push({ position: node.body.end - 1, text: '});', order: order++ });
			} else {
				edits.push({
					position: node.body.getStart(sourceFile),
					text: `${runName}(${planIndex},${args},${asyncCallback}()=>(`,
					order: order++,
				});
				edits.push({ position: node.body.end, text: '))', order: order++ });
			}
			ts.forEachChild(node, (child) => visit(child, collected));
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

		ts.forEachChild(node, (child) => visit(child, caller));
	};
	visit(sourceFile);
	if (edits.length === 0) return undefined;

	const insertAt = insertPositionAfterPrologue(source, sourceFile);
	edits.push({
		position: insertAt,
		text: preambleInsert(
			source,
			insertAt,
			modulePreamble(runName, plansName, JSON.stringify(delta.functions.map((fn) => fn.plan))),
		),
		order: -1,
	});
	edits.sort((left, right) => right.position - left.position || right.order - left.order);
	let transformed = source;
	for (const edit of edits) {
		transformed = `${transformed.slice(0, edit.position)}${edit.text}${transformed.slice(edit.position)}`;
	}
	return { code: transformed, delta };
};
