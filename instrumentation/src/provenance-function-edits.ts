/**
 * Lightweight enter/leave/suspend wraps that only maintain JSON provenance
 * frames. No recorder events, identities, or observe sites.
 */
import ts from 'typescript';
import { type Edit, uniqueName, wrap } from './edits';
import { peel } from './parse-source';
import { decideAsyncInstrumentation, isAsyncFunctionLike } from './suspension-whitelist';
import { RASPUTIN_INSTRUMENTATION_PREAMBLE } from './transform-source';

type WrapTarget = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

const PROVENANCE_HANDLE_CALLEE = 'globalThis.__rasputinN';
const PROVENANCE_HANDLE_GUARD =
	'globalThis.__rasputinN??=function(){return{leave:function(v){return v},end:function(){},suspend:function(v){return v},resume:function(v){return v}}};';

const isProvenanceTarget = (node: ts.Node): node is WrapTarget =>
	(ts.isFunctionDeclaration(node) ||
		ts.isFunctionExpression(node) ||
		ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node)) &&
	node.body !== undefined &&
	!node.asteriskToken;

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

const walkOwnBody = (node: WrapTarget, visitNode: (candidate: ts.Node) => void) => {
	if (!node.body) return;
	const visit = (candidate: ts.Node) => {
		if (candidate !== node && ts.isFunctionLike(candidate)) return;
		visitNode(candidate);
		ts.forEachChild(candidate, visit);
	};
	visit(node.body);
};

const producerName = (node: ts.CallExpression): string | undefined => {
	const callee = peel(node.expression);
	if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
		return callee.name.text;
	}
	return undefined;
};

const NON_PROVENANCE_ROOTS = new Set([
	'String',
	'Number',
	'Boolean',
	'Object',
	'Array',
	'Error',
	'TypeError',
	'RangeError',
	'SyntaxError',
	'URIError',
	'EvalError',
	'ReferenceError',
	'Symbol',
	'BigInt',
	'Math',
	'JSON',
	'Date',
	'Promise',
	'console',
	'parseInt',
	'parseFloat',
	'isNaN',
	'isFinite',
	'encodeURIComponent',
	'decodeURIComponent',
	'encodeURI',
	'decodeURI',
]);

const callCanCarryProvenance = (node: ts.CallExpression): boolean => {
	const name = producerName(node);
	if (name === 'json' || name === 'parse') return true;
	if (name === 'call' || name === 'apply') return false;
	const callee = peel(node.expression);
	if (ts.isIdentifier(callee)) return !NON_PROVENANCE_ROOTS.has(callee.text);
	if (ts.isPropertyAccessExpression(callee)) {
		const object = peel(callee.expression);
		if (ts.isIdentifier(object) && NON_PROVENANCE_ROOTS.has(object.text)) {
			return object.text === 'JSON' && callee.name.text === 'parse';
		}
	}
	return true;
};

const returnedExpressionNeedsProvenance = (expression: ts.Expression): boolean => {
	const inner = peel(expression);
	if (ts.isAwaitExpression(inner)) return true;
	if (ts.isCallExpression(inner)) return callCanCarryProvenance(inner);
	return false;
};

const functionNeedsProvenance = (node: WrapTarget): boolean => {
	if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
		const body = peel(node.body);
		if (ts.isAwaitExpression(body)) return true;
		if (ts.isCallExpression(body)) return callCanCarryProvenance(body);
		return false;
	}
	let needed = false;
	walkOwnBody(node, (candidate) => {
		if (needed) return;
		if (ts.isAwaitExpression(candidate)) {
			needed = true;
			return;
		}
		if (ts.isReturnStatement(candidate) && candidate.expression) {
			if (returnedExpressionNeedsProvenance(candidate.expression)) needed = true;
			return;
		}
		if (ts.isCallExpression(candidate)) {
			const name = producerName(candidate);
			if (name === 'json' || name === 'parse') needed = true;
		}
	});
	return needed;
};

const collectReturnWraps = (
	node: WrapTarget,
	sourceFile: ts.SourceFile,
	handleName: string,
	edits: Edit[],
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
			1,
		);
	});
};

const collectAwaitSuspends = (
	node: WrapTarget,
	sourceFile: ts.SourceFile,
	handleName: string,
	edits: Edit[],
) => {
	walkOwnBody(node, (candidate) => {
		if (!ts.isAwaitExpression(candidate)) return;
		wrap(
			edits,
			candidate.expression.getStart(sourceFile),
			candidate.expression.end,
			`${handleName}.suspend(`,
			')',
			15,
		);
	});
};

const functionRef = (node: WrapTarget): string | undefined => {
	if (node.name && ts.isIdentifier(node.name)) {
		if (ts.isMethodDeclaration(node)) return undefined;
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

export const collectProvenanceFunctionEdits = (
	source: string,
	sourceFile: ts.SourceFile,
): { edits: Edit[]; functionWraps: number } => {
	const edits: Edit[] = [];
	const handleName = uniqueName(source, '__rasputinPH__');
	const errorName = uniqueName(source, '__rasputinPE__');
	let functionWraps = 0;
	const visit = (node: ts.Node) => {
		if (isProvenanceTarget(node) && functionNeedsProvenance(node)) {
			const decision = isAsyncFunctionLike(node)
				? decideAsyncInstrumentation(node, sourceFile)
				: { action: 'inline' as const };
			if (decision.action !== 'skip') {
				const ref = functionRef(node);
				const enter = ref ? `${PROVENANCE_HANDLE_CALLEE}(${ref})` : `${PROVENANCE_HANDLE_CALLEE}()`;
				const epilogue = `}catch(${errorName}){throw ${errorName};}finally{${handleName}.end();}`;
				if (ts.isBlock(node.body)) {
					const openAt = functionBodyPrologueEnd(node.body, sourceFile);
					const closeAt = node.body.end - 1;
					wrap(edits, openAt, closeAt, `;const ${handleName}=${enter};try{`, epilogue, 0);
					collectReturnWraps(node, sourceFile, handleName, edits);
					if (decision.action === 'suspend_resume') {
						collectAwaitSuspends(node, sourceFile, handleName, edits);
					}
				} else {
					wrap(
						edits,
						node.body.getStart(sourceFile),
						node.body.end,
						`{;const ${handleName}=${enter};try{return (${handleName}.leave((`,
						`)));${epilogue}}`,
						0,
					);
					if (decision.action === 'suspend_resume') {
						collectAwaitSuspends(node, sourceFile, handleName, edits);
					}
				}
				functionWraps += 1;
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	if (functionWraps > 0) {
		const insertAt = insertPositionAfterPrologue(source, sourceFile);
		edits.push({
			position: insertAt,
			text: preambleInsert(
				source,
				insertAt,
				`${RASPUTIN_INSTRUMENTATION_PREAMBLE}${PROVENANCE_HANDLE_GUARD}`,
			),
			deleteCount: 0,
			depth: -1,
			width: 0,
			kind: 'replace',
		});
	}
	return { edits, functionWraps };
};
