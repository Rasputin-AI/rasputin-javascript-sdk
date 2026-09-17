import type { CompilerPolicy } from '@rasputin-ai/instrumentation';
import { isSvelteCompiledPath } from '@rasputin-ai/instrumentation';
import ts from 'typescript';
import {
	enclosingSvelteRuntimeMethod,
	isSvelteCompilerCall,
	svelteGeneratedIdentifierCallees,
	svelteRuntimeMethod,
} from './svelte-generated';

const SVELTE_REACTIVE_CALLBACKS = new Map([
	['derived', { name: '$derived', reason: 'svelte $derived callback', kind: 'derived' as const }],
	['user_effect', { name: '$effect', reason: 'svelte $effect callback', kind: 'effect' as const }],
	[
		'user_pre_effect',
		{ name: '$effect.pre', reason: 'svelte $effect.pre callback', kind: 'effect.pre' as const },
	],
]);

const SVELTE_EVENT_CALLBACKS = new Set(['delegated', 'event']);

const SVELTE_RUNE_ROOTS = new Set([
	'$state',
	'$derived',
	'$effect',
	'$props',
	'$bindable',
	'$inspect',
	'$host',
]);

const parameterNames = (node: ts.FunctionLikeDeclaration): string[] => {
	const names: string[] = [];
	for (const parameter of node.parameters) {
		if (ts.isIdentifier(parameter.name)) names.push(parameter.name.text);
	}
	return names;
};

const isSvelteComponentWrapper = (node: ts.FunctionLikeDeclaration): boolean => {
	const names = parameterNames(node);
	return names.includes('$$anchor') && names.includes('$$props');
};

const isSvelteGeneratedBlock = (node: ts.FunctionLikeDeclaration): boolean => {
	const names = parameterNames(node);
	if (names.includes('$$props')) return false;
	return names.includes('$$anchor') || names.includes('$$render');
};

const isSvelteChildPropThunk = (node: ts.FunctionLikeDeclaration): boolean => {
	const parent = node.parent;
	if (!parent || !ts.isPropertyAssignment(parent)) return false;
	const object = parent.parent;
	if (!object || !ts.isObjectLiteralExpression(object)) return false;
	const call = object.parent;
	if (!call || !ts.isCallExpression(call)) return false;
	return call.arguments.some((argument) => argument === object);
};

const isSvelteRuneCall = (node: ts.CallExpression | ts.NewExpression): boolean => {
	if (!ts.isCallExpression(node)) return false;
	let current: ts.Expression = node.expression;
	while (ts.isPropertyAccessExpression(current)) current = current.expression;
	return ts.isIdentifier(current) && SVELTE_RUNE_ROOTS.has(current.text);
};

export const svelteClientPolicy: CompilerPolicy = {
	isCompiledModulePath: isSvelteCompiledPath,
	classifyFunction: ({ node, filePath, name, body }) => {
		if (!isSvelteCompiledPath(filePath)) return undefined;
		if (isSvelteComponentWrapper(node)) {
			return {
				captureClass: 'structure',
				captureReason: 'svelte component wrapper',
				role: 'component-wrapper',
				useSyntheticLocation: true,
			};
		}
		if (/^\$[A-Za-z]/.test(name)) {
			return {
				captureClass: 'skip',
				captureReason: 'svelte store subscription',
				role: 'store-subscription',
			};
		}
		if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
			return {
				captureClass: 'skip',
				captureReason: 'svelte generated accessor',
				role: 'generated-accessor',
			};
		}
		if (isSvelteGeneratedBlock(node)) {
			return {
				captureClass: 'skip',
				captureReason: 'svelte generated block',
				role: 'generated-block',
			};
		}
		if (isSvelteChildPropThunk(node)) {
			if (body.isLiteralOnly || body.isIdentity || body.isSimpleRead || body.isPredicate) {
				return {
					captureClass: 'skip',
					captureReason: 'svelte prop thunk',
					role: 'generated-prop-thunk',
				};
			}
			return {
				captureClass: 'full',
				captureReason: 'svelte user callback',
				role: 'user-callback',
			};
		}
		const runtimeMethod = svelteRuntimeMethod(node);
		if (runtimeMethod) {
			const reactive = SVELTE_REACTIVE_CALLBACKS.get(runtimeMethod);
			if (reactive) {
				if (body.isLiteralOnly) {
					return {
						captureClass: 'skip',
						captureReason: 'literal-only return',
						role: 'reactive',
					};
				}
				return {
					captureClass: 'reactive-sparse',
					captureReason: reactive.reason,
					role: 'reactive',
					inferredName: name === 'anonymous' ? reactive.name : undefined,
					reactiveKind: reactive.kind,
				};
			}
			if (SVELTE_EVENT_CALLBACKS.has(runtimeMethod)) {
				if (body.isLiteralOnly) {
					return {
						captureClass: 'skip',
						captureReason: 'literal-only return',
						role: 'user-callback',
					};
				}
				return {
					captureClass: 'full',
					captureReason: 'svelte user callback',
					role: 'user-callback',
				};
			}
			return {
				captureClass: 'skip',
				captureReason: 'svelte generated callback',
				role: 'generated-callback',
			};
		}
		if (enclosingSvelteRuntimeMethod(node)) {
			return {
				captureClass: 'skip',
				captureReason: 'svelte generated callback',
				role: 'generated-callback',
			};
		}
		return undefined;
	},
	finalizeClassifications: (items) => {
		const hasUserWork = items.some(
			(item) => item.captureClass === 'full' || item.captureClass === 'reactive-sparse',
		);
		if (hasUserWork) return;
		for (const item of items) {
			if (item.compilerRole !== 'component-wrapper') continue;
			item.captureClass = 'skip';
			item.captureReason = 'svelte presentational wrapper';
			item.compilerRole = 'presentational-wrapper';
		}
	},
	isCompilerCall: ({ node, sourceFile, filePath }) => {
		if (isSvelteRuneCall(node)) return true;
		if (!isSvelteCompiledPath(filePath)) return false;
		return isSvelteCompilerCall(node, sourceFile, svelteGeneratedIdentifierCallees(sourceFile));
	},
};
