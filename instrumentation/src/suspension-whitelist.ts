/**
 * Phase-1 async instrumentation is a whitelist. Anything we have not proven
 * exact — `for await`, `await using`, async generators, unknown future
 * syntax — is skipped rather than approximated.
 */
import ts from 'typescript';
import type { InstrumentationSkipReason } from './instrumentation-manifest-delta';

const nodeFlags = ts.NodeFlags as unknown as Record<string, number>;
const AWAIT_USING_FLAG = nodeFlags.AwaitUsing ?? 0;
const USING_FLAG = nodeFlags.Using ?? 0;

const KNOWN_SUSPENSION_KIND_NAMES = [
	'AwaitExpression',
	'AwaitKeyword',
	'YieldExpression',
	'YieldKeyword',
	'UsingKeyword',
] as const;

export const knownSuspensionSyntaxKindNames = (): readonly string[] => KNOWN_SUSPENSION_KIND_NAMES;

export const unexpectedSuspensionSyntaxKindNames = (): string[] => {
	const known = new Set<string>(KNOWN_SUSPENSION_KIND_NAMES);
	const unexpected: string[] = [];
	for (const [name, value] of Object.entries(ts.SyntaxKind)) {
		if (typeof value !== 'number') continue;
		if (!/Await|Yield|Using/.test(name)) continue;
		if (known.has(name)) continue;
		unexpected.push(name);
	}
	return unexpected.sort();
};

export type AsyncInstrumentationAction =
	| { action: 'skip'; reason: InstrumentationSkipReason }
	| { action: 'inline' }
	| { action: 'suspend_resume' };

type FunctionLike = ts.FunctionLikeDeclaration;

const isFunctionLike = (node: ts.Node): node is FunctionLike => ts.isFunctionLike(node);

export const isAsyncFunctionLike = (node: FunctionLike): boolean =>
	(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Async) !== 0;

export const isAsyncGeneratorLike = (node: ts.Node): node is FunctionLike =>
	isFunctionLike(node) &&
	isAsyncFunctionLike(node) &&
	'asteriskToken' in node &&
	Boolean(node.asteriskToken);

export const isSyncGeneratorLike = (node: ts.Node): node is FunctionLike =>
	isFunctionLike(node) &&
	'asteriskToken' in node &&
	Boolean(node.asteriskToken) &&
	!isAsyncFunctionLike(node);

const visitOwnBody = (
	node: FunctionLike,
	visitNode: (candidate: ts.Node) => boolean | undefined,
) => {
	if (!node.body) return;
	const visit = (candidate: ts.Node) => {
		if (candidate !== node && isFunctionLike(candidate)) {
			visitNode(candidate);
			return;
		}
		if (visitNode(candidate)) return;
		ts.forEachChild(candidate, visit);
	};
	visit(node.body);
};

const nestedFunctionSpans = (
	node: FunctionLike,
	sourceFile: ts.SourceFile,
): Array<[number, number]> => {
	const spans: Array<[number, number]> = [];
	visitOwnBody(node, (candidate) => {
		if (candidate !== node && isFunctionLike(candidate)) {
			spans.push([candidate.getStart(sourceFile), candidate.end]);
		}
		return undefined;
	});
	return spans.sort((left, right) => left[0] - right[0]);
};

const slicesOutside = (
	start: number,
	end: number,
	spans: ReadonlyArray<[number, number]>,
): Array<[number, number]> => {
	const slices: Array<[number, number]> = [];
	let cursor = start;
	for (const [from, to] of spans) {
		if (to <= cursor) continue;
		if (from >= end) break;
		if (from > cursor) slices.push([cursor, Math.min(from, end)]);
		cursor = Math.max(cursor, to);
	}
	if (cursor < end) slices.push([cursor, end]);
	return slices;
};

const sliceHasAwaitKeyword = (source: string, start: number, end: number): boolean => {
	if (end <= start) return false;
	const scanner = ts.createScanner(
		ts.ScriptTarget.Latest,
		true,
		ts.LanguageVariant.Standard,
		source.slice(start, end),
	);
	while (true) {
		const token = scanner.scan();
		if (token === ts.SyntaxKind.EndOfFileToken) return false;
		if (token === ts.SyntaxKind.AwaitKeyword) return true;
	}
};

export const ownBodyHasAwaitKeyword = (node: FunctionLike, sourceFile: ts.SourceFile): boolean => {
	if (!node.body) return false;
	const spans = nestedFunctionSpans(node, sourceFile);
	for (const [start, end] of slicesOutside(node.body.getStart(sourceFile), node.body.end, spans)) {
		if (sliceHasAwaitKeyword(sourceFile.text, start, end)) return true;
	}
	return false;
};

const isAwaitUsingList = (node: ts.VariableDeclarationList): boolean => {
	const text = node.getText().trimStart();
	if (text.startsWith('await using')) return true;
	if (AWAIT_USING_FLAG === 0 || USING_FLAG === 0) return false;
	// AwaitUsing is a composite flag; a bitmask test is true for ordinary `const`.
	return (node.flags & AWAIT_USING_FLAG) === AWAIT_USING_FLAG && (node.flags & USING_FLAG) !== 0;
};

const unknownSuspensionKind = (node: ts.Node): boolean => {
	const name = ts.SyntaxKind[node.kind];
	if (typeof name !== 'string' || !/Await|Yield|Using/.test(name)) return false;
	return !(KNOWN_SUSPENSION_KIND_NAMES as readonly string[]).includes(name);
};

export type OwnSuspensionFacts = {
	awaitExpressions: boolean;
	forAwait: boolean;
	awaitUsing: boolean;
	unknown: boolean;
	awaitKeyword: boolean;
};

export const ownSuspensionFacts = (
	node: FunctionLike,
	sourceFile: ts.SourceFile,
): OwnSuspensionFacts => {
	const facts: OwnSuspensionFacts = {
		awaitExpressions: false,
		forAwait: false,
		awaitUsing: false,
		unknown: false,
		awaitKeyword: ownBodyHasAwaitKeyword(node, sourceFile),
	};
	visitOwnBody(node, (candidate) => {
		if (ts.isAwaitExpression(candidate)) facts.awaitExpressions = true;
		if (ts.isForOfStatement(candidate) && candidate.awaitModifier) facts.forAwait = true;
		if (ts.isVariableDeclarationList(candidate) && isAwaitUsingList(candidate)) {
			facts.awaitUsing = true;
		}
		if (unknownSuspensionKind(candidate)) facts.unknown = true;
		return undefined;
	});
	return facts;
};

const bodyHasDirectEval = (node: FunctionLike): boolean => {
	let found = false;
	visitOwnBody(node, (candidate) => {
		if (
			ts.isCallExpression(candidate) &&
			ts.isIdentifier(candidate.expression) &&
			candidate.expression.text === 'eval'
		) {
			found = true;
		}
		return found;
	});
	return found;
};

export const decideAsyncInstrumentation = (
	node: FunctionLike,
	sourceFile: ts.SourceFile,
): AsyncInstrumentationAction => {
	if (isAsyncGeneratorLike(node)) return { action: 'skip', reason: 'unsupported_async_generator' };
	if (!isAsyncFunctionLike(node)) return { action: 'inline' };
	if (bodyHasDirectEval(node)) return { action: 'skip', reason: 'direct_eval' };

	const facts = ownSuspensionFacts(node, sourceFile);
	if (facts.unknown) return { action: 'skip', reason: 'unknown_suspension' };
	if (facts.forAwait) return { action: 'skip', reason: 'unsupported_for_await' };
	if (facts.awaitUsing) return { action: 'skip', reason: 'await_using' };
	if (facts.awaitKeyword && !facts.awaitExpressions) {
		return { action: 'skip', reason: 'unknown_suspension' };
	}
	if (facts.awaitExpressions) return { action: 'suspend_resume' };
	return { action: 'inline' };
};
