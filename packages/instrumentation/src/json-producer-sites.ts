/**
 * V1 provenance call rewriting.
 *
 * Coverage is optional; single-evaluation semantics are not. Only identifier
 * and simple `obj.foo` / `this.foo` calls are rewritten. JSON.parse and
 * `.json()` also go through the native-producer helper. Await of a non-call
 * value is tagged without rewriting a call. Anything else is left untouched.
 */
import ts from 'typescript';
import { type Edit, uniqueName, wrap } from './edits';
import { parseSource, peel } from './parse-source';
import { RASPUTIN_INSTRUMENTATION_PREAMBLE } from './transform-source';

const JSON_METHOD_CALLEE = 'globalThis.__rasputinM';
const JSON_AWAIT_CALLEE = 'globalThis.__rasputinA';
const JSON_ADOPT_CALLEE = 'globalThis.__rasputinP';

const JSON_PRODUCER_GUARD =
	'globalThis.__rasputinM??=function(r,f){return Reflect.apply(f,r,[].slice.call(arguments,2))};' +
	'globalThis.__rasputinA??=function(v){return v};' +
	'globalThis.__rasputinP??=function(p){return p};';

const isSimpleReceiver = (expression: ts.Expression): boolean => {
	const receiver = peel(expression);
	return ts.isIdentifier(receiver) || receiver.kind === ts.SyntaxKind.ThisKeyword;
};

const isSimpleIdentifierCall = (node: ts.CallExpression): boolean =>
	!node.questionDotToken && ts.isIdentifier(node.expression);

const isSimpleMethodCall = (node: ts.CallExpression): boolean => {
	if (node.questionDotToken) return false;
	const callee = node.expression;
	return (
		ts.isPropertyAccessExpression(callee) &&
		!callee.questionDotToken &&
		ts.isIdentifier(callee.name) &&
		!ts.isPrivateIdentifier(callee.name) &&
		isSimpleReceiver(callee.expression)
	);
};

const isSimpleProvenanceCall = (node: ts.CallExpression): boolean =>
	isSimpleIdentifierCall(node) || isSimpleMethodCall(node);

const isJsonParseCall = (node: ts.CallExpression): boolean => {
	if (!isSimpleMethodCall(node)) return false;
	const callee = node.expression;
	if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'parse') return false;
	const object = peel(callee.expression);
	return ts.isIdentifier(object) && object.text === 'JSON';
};

const methodName = (node: ts.CallExpression): string | undefined => {
	if (!isSimpleMethodCall(node)) return undefined;
	const callee = node.expression;
	return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
};

const containsNestedAwaitOrFunction = (node: ts.Node): boolean => {
	let found = false;
	const visit = (candidate: ts.Node) => {
		if (candidate !== node && (ts.isAwaitExpression(candidate) || ts.isFunctionLike(candidate))) {
			found = true;
			return;
		}
		if (!found) ts.forEachChild(candidate, visit);
	};
	visit(node);
	return found;
};

const isSimpleProducerCall = (node: ts.CallExpression): boolean => {
	if (containsNestedAwaitOrFunction(node)) return false;
	if (isJsonParseCall(node)) return true;
	return methodName(node) === 'json';
};

const isAwaitExpressionOf = (node: ts.Node): boolean => {
	let current: ts.Node | undefined = node;
	while (current.parent) {
		const parent: ts.Node = current.parent;
		if (
			ts.isParenthesizedExpression(parent) ||
			ts.isNonNullExpression(parent) ||
			ts.isAsExpression(parent) ||
			ts.isTypeAssertionExpression(parent) ||
			ts.isSatisfiesExpression(parent)
		) {
			current = parent;
			continue;
		}
		return ts.isAwaitExpression(parent) && parent.expression === current;
	}
	return false;
};

const isDirectSuperCall = (node: ts.CallExpression): boolean =>
	node.expression.kind === ts.SyntaxKind.SuperKeyword;

const SVELTE_RUNE_ROOTS = new Set([
	'$state',
	'$derived',
	'$effect',
	'$props',
	'$bindable',
	'$inspect',
	'$host',
]);

const isSvelteRuneCall = (node: ts.CallExpression): boolean => {
	let current: ts.Expression = peel(node.expression);
	while (ts.isPropertyAccessExpression(current)) {
		current = peel(current.expression);
	}
	return ts.isIdentifier(current) && SVELTE_RUNE_ROOTS.has(current.text);
};

const isSvelteSourcePath = (filePath: string): boolean => filePath.includes('.svelte');

const isSvelteCompilerCall = (node: ts.CallExpression, filePath: string): boolean => {
	if (isSvelteRuneCall(node)) return true;
	if (!isSvelteSourcePath(filePath)) return false;
	const callee = peel(node.expression);
	if (!ts.isPropertyAccessExpression(callee)) return false;
	const object = peel(callee.expression);
	return ts.isIdentifier(object) && object.text === '$';
};

const outerExpression = (node: ts.Node): ts.Node => {
	let current = node;
	while (current.parent) {
		const parent = current.parent;
		if (
			(ts.isParenthesizedExpression(parent) ||
				ts.isNonNullExpression(parent) ||
				ts.isAsExpression(parent) ||
				ts.isTypeAssertionExpression(parent) ||
				ts.isSatisfiesExpression(parent)) &&
			parent.expression === current
		) {
			current = parent;
			continue;
		}
		break;
	}
	return current;
};

const isReturnedOrBoundCall = (node: ts.CallExpression): boolean => {
	const expression = outerExpression(node);
	const parent = expression.parent;
	if (!parent) return false;
	if (ts.isReturnStatement(parent) && parent.expression === expression) return true;
	if (ts.isVariableDeclaration(parent) && parent.initializer === expression) return true;
	if (
		ts.isBinaryExpression(parent) &&
		parent.right === expression &&
		parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
	) {
		return true;
	}
	return false;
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
	const name = methodName(node);
	if (name === 'json' || name === 'parse') return true;
	if (name === 'call' || name === 'apply') return false;
	const callee = node.expression;
	if (ts.isIdentifier(callee)) return !NON_PROVENANCE_ROOTS.has(callee.text);
	if (ts.isPropertyAccessExpression(callee)) {
		const object = peel(callee.expression);
		if (ts.isIdentifier(object) && NON_PROVENANCE_ROOTS.has(object.text)) {
			return object.text === 'JSON' && callee.name.text === 'parse';
		}
	}
	return true;
};

const shouldAdoptCall = (node: ts.CallExpression, filePath: string): boolean => {
	if (
		isAwaitExpressionOf(node) ||
		isDirectSuperCall(node) ||
		isSvelteCompilerCall(node, filePath)
	) {
		return false;
	}
	if (ts.isComputedPropertyName(outerExpression(node).parent)) return false;
	if (!isSimpleProvenanceCall(node)) return false;
	return isReturnedOrBoundCall(node) && callCanCarryProvenance(node);
};

const shouldAdoptAwaitCall = (node: ts.CallExpression, filePath: string): boolean => {
	if (isSvelteCompilerCall(node, filePath) || !isSimpleProvenanceCall(node)) return false;
	return callCanCarryProvenance(node);
};

const replaceProducerCall = (
	node: ts.CallExpression,
	sourceFile: ts.SourceFile,
	receiverName: string,
): string => {
	const callee = node.expression;
	if (!ts.isPropertyAccessExpression(callee)) return node.getText(sourceFile);
	const args = node.arguments.map((argument) => argument.getText(sourceFile));
	const extra = args.length > 0 ? `,${args.join(',')}` : '';
	const receiver = callee.expression.getText(sourceFile);
	const method = `${receiverName}.${callee.name.text}`;
	return `((${receiverName})=>${JSON_METHOD_CALLEE}(${receiverName},${method}${extra}))(${receiver})`;
};

const hasBlockBody = (node: ts.Node): node is ts.FunctionLikeDeclaration & { body: ts.Block } => {
	if (
		!ts.isFunctionDeclaration(node) &&
		!ts.isFunctionExpression(node) &&
		!ts.isArrowFunction(node) &&
		!ts.isMethodDeclaration(node) &&
		!ts.isConstructorDeclaration(node) &&
		!ts.isGetAccessorDeclaration(node) &&
		!ts.isSetAccessorDeclaration(node)
	) {
		return false;
	}
	return node.body !== undefined && ts.isBlock(node.body);
};

const owningFunctionBody = (node: ts.Node): ts.Block | undefined => {
	let current: ts.Node | undefined = node;
	while (current) {
		if (hasBlockBody(current)) return current.body;
		current = current.parent;
	}
	return undefined;
};

const callOpenParen = (node: ts.CallExpression, sourceFile: ts.SourceFile): number => {
	const text = sourceFile.text;
	for (let index = node.expression.getEnd(); index < node.end; index += 1) {
		if (text.charCodeAt(index) === 40) return index;
	}
	return node.arguments.pos;
};

const callCloseParen = (node: ts.CallExpression, sourceFile: ts.SourceFile): number => {
	const text = sourceFile.text;
	for (let index = node.end - 1; index >= node.arguments.pos; index -= 1) {
		if (text.charCodeAt(index) === 41) return index;
	}
	return node.end - 1;
};

const adoptCall = (
	edits: Edit[],
	node: ts.CallExpression,
	sourceFile: ts.SourceFile,
	receiverName: string,
	fnName: string,
	slotName: string,
	slot = false,
): void => {
	const start = node.getStart(sourceFile);
	const end = node.end;
	const depth = slot ? 17 : 14;
	const wrapOpen = (inner: string) => (slot ? `(${slotName}={p:${inner}` : inner);
	const wrapClose = (inner: string) => (slot ? `${inner}},${slotName}.p)` : inner);
	const callee = node.expression;
	if (ts.isIdentifier(callee)) {
		wrap(
			edits,
			start,
			end,
			wrapOpen(`((${fnName})=>${JSON_ADOPT_CALLEE}(`),
			wrapClose(`,${fnName}))(${callee.text})`),
			depth,
		);
		edits.push({
			position: callee.getStart(sourceFile),
			text: fnName,
			deleteCount: callee.end - callee.getStart(sourceFile),
			depth: 18,
			width: callee.end - callee.getStart(sourceFile),
			kind: 'replace',
		});
		return;
	}
	if (!isSimpleMethodCall(node) || !ts.isPropertyAccessExpression(callee)) return;
	const receiver = callee.expression.getText(sourceFile);
	const method = callee.name.text;
	const open = callOpenParen(node, sourceFile);
	const close = callCloseParen(node, sourceFile);
	wrap(
		edits,
		start,
		end,
		wrapOpen(`((${receiverName})=>((${fnName})=>${JSON_ADOPT_CALLEE}(`),
		wrapClose(`,${fnName}))(${receiverName}.${method}))(${receiver})`),
		depth,
	);
	edits.push({
		position: start,
		text: `Reflect.apply(${fnName},${receiverName},[`,
		deleteCount: open + 1 - start,
		depth: 18,
		width: open + 1 - start,
		kind: 'replace',
	});
	edits.push({
		position: close,
		text: '])',
		deleteCount: 1,
		depth: 18,
		width: 1,
		kind: 'replace',
	});
};

const skippedComplexCall = (node: ts.CallExpression, filePath: string): boolean => {
	if (isSvelteCompilerCall(node, filePath) || isDirectSuperCall(node)) return false;
	if (isSimpleProvenanceCall(node)) return false;
	if (!callCanCarryProvenance(node)) return false;
	return true;
};

export const collectJsonProducerEdits = (
	source: string,
	filePath: string,
	sourceFile = parseSource(source, filePath),
	options?: { adoptCalls?: boolean },
): {
	edits: Edit[];
	awaitWraps: number;
	callWraps: number;
	provenanceSkippedComplexCall: number;
} => {
	const adoptCalls = options?.adoptCalls === true;
	const receiverName = uniqueName(source, '__rasputinJ');
	const adoptFnName = uniqueName(source, '__rasputinC');
	const slotName = uniqueName(source, '__rasputinS');
	const edits: Edit[] = [];
	const bodies = new Set<ts.Block>();
	let awaitWraps = 0;
	let callWraps = 0;
	let provenanceSkippedComplexCall = 0;
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node) && isSimpleProducerCall(node) && !isAwaitExpressionOf(node)) {
			edits.push({
				position: node.getStart(sourceFile),
				text: replaceProducerCall(node, sourceFile, receiverName),
				deleteCount: node.end - node.getStart(sourceFile),
				depth: 18,
				width: node.end - node.getStart(sourceFile),
				kind: 'replace',
			});
			callWraps += 1;
		} else if (adoptCalls && ts.isCallExpression(node) && shouldAdoptCall(node, filePath)) {
			adoptCall(edits, node, sourceFile, receiverName, adoptFnName, slotName);
			callWraps += 1;
		} else if (
			ts.isCallExpression(node) &&
			!isAwaitExpressionOf(node) &&
			isReturnedOrBoundCall(node) &&
			skippedComplexCall(node, filePath)
		) {
			provenanceSkippedComplexCall += 1;
		}
		if (ts.isAwaitExpression(node)) {
			const inner = peel(node.expression);
			const producer = ts.isCallExpression(inner) && isSimpleProducerCall(inner);
			const adoptInner =
				adoptCalls && ts.isCallExpression(inner) && shouldAdoptAwaitCall(inner, filePath);
			const adoptValue = adoptCalls && !ts.isCallExpression(inner);
			if (producer || adoptInner || adoptValue) {
				if (producer && ts.isCallExpression(inner)) {
					edits.push({
						position: node.expression.getStart(sourceFile),
						text: `(${slotName}={p:${replaceProducerCall(inner, sourceFile, receiverName)}},${slotName}.p)`,
						deleteCount: node.expression.end - node.expression.getStart(sourceFile),
						depth: 17,
						width: node.expression.end - node.expression.getStart(sourceFile),
						kind: 'replace',
					});
					callWraps += 1;
				} else if (adoptInner && ts.isCallExpression(inner)) {
					if (node.expression === inner) {
						adoptCall(edits, inner, sourceFile, receiverName, adoptFnName, slotName, true);
					} else {
						wrap(
							edits,
							node.expression.getStart(sourceFile),
							node.expression.end,
							`(${slotName}={p:`,
							`},${slotName}.p)`,
							17,
						);
						adoptCall(edits, inner, sourceFile, receiverName, adoptFnName, slotName);
					}
					callWraps += 1;
				} else {
					wrap(
						edits,
						node.expression.getStart(sourceFile),
						node.expression.end,
						`(${slotName}={p:${JSON_ADOPT_CALLEE}(`,
						`)},${slotName}.p)`,
						17,
					);
				}
				wrap(
					edits,
					node.getStart(sourceFile),
					node.end,
					`${JSON_AWAIT_CALLEE}(`,
					`,${slotName}.p)`,
					16,
				);
				awaitWraps += 1;
				const body = owningFunctionBody(node);
				if (body) bodies.add(body);
			} else if (ts.isCallExpression(inner) && skippedComplexCall(inner, filePath)) {
				provenanceSkippedComplexCall += 1;
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	if (edits.length > 0) {
		edits.push({
			position: 0,
			text: `${RASPUTIN_INSTRUMENTATION_PREAMBLE}${JSON_PRODUCER_GUARD}`,
			deleteCount: 0,
			depth: -1,
			width: 0,
			kind: 'replace',
		});
	}
	for (const body of bodies) {
		edits.push({
			position: body.getStart(sourceFile) + 1,
			text: `var ${slotName};`,
			deleteCount: 0,
			depth: 1,
			width: 0,
			kind: 'replace',
		});
	}
	return { edits, awaitWraps, callWraps, provenanceSkippedComplexCall };
};
