/**
 * Native JSON producer recognition and identity-bound provenance.
 *
 * Trust moves only along an exact Promise/value identity that belongs to the
 * same instrumented invocation: a named adopt frame bound by callee match, or
 * an already-noted identity. Unnamed frames never join the stack. There is no
 * ambient leftover that a later Promise can consume.
 */
import { tagJsonParseResult } from './captured-value';

const nativeResponseJson = (() => {
	const response = Reflect.get(globalThis, 'Response');
	if (typeof response !== 'function') return undefined;
	const proto = Reflect.get(response, 'prototype');
	if (!proto || typeof proto !== 'object') return undefined;
	const json = Reflect.get(proto, 'json');
	return typeof json === 'function' ? json : undefined;
})();

const nativeJsonParse = (() => {
	const json = Reflect.get(globalThis, 'JSON');
	if (!json || typeof json !== 'object') return undefined;
	const parse = Reflect.get(json, 'parse');
	return typeof parse === 'function' ? parse : undefined;
})();

const nativeJsonPromises = new WeakSet<object>();
const notedDependents = new WeakMap<object, object[]>();

type JsonAdoptFrame = {
	fn: object | undefined;
	yielded: boolean;
	exited: boolean;
	adopted: boolean;
	bound: boolean;
	left: object | undefined;
	asyncPromise: object | undefined;
};

const adoptStack: JsonAdoptFrame[] = [];

export const jsonProducerStats = {
	method: 0,
	await: 0,
	adopt: 0,
	handle: 0,
};

const applyCall = (fn: unknown, receiver: unknown, args: readonly unknown[]): unknown => {
	if (typeof fn === 'function') return Reflect.apply(fn, receiver, args);
	return Reflect.apply(fn as never, receiver, args);
};

const isObject = (value: unknown): value is object => value !== null && typeof value === 'object';

const isFn = (value: unknown): value is object => typeof value === 'function';

const pruneAdoptedFrames = (): void => {
	while (adoptStack.length > 0) {
		const top = adoptStack[adoptStack.length - 1];
		if (!top?.adopted) break;
		adoptStack.pop();
	}
};

const noteNativeJsonPromise = (value: unknown): void => {
	if (!isObject(value)) return;
	try {
		if (nativeJsonPromises.has(value)) return;
		nativeJsonPromises.add(value);
	} catch {
		return;
	}
	const dependents = notedDependents.get(value);
	if (!dependents) return;
	notedDependents.delete(value);
	for (const dependent of dependents) noteNativeJsonPromise(dependent);
};

const linkNotedPromise = (from: object, to: object): void => {
	if (from === to) return;
	if (isNotedNativeJsonPromise(from)) {
		noteNativeJsonPromise(to);
		return;
	}
	const existing = notedDependents.get(from);
	if (existing) existing.push(to);
	else notedDependents.set(from, [to]);
};

const isNotedNativeJsonPromise = (value: unknown): boolean => {
	if (!isObject(value)) return false;
	try {
		return nativeJsonPromises.has(value);
	} catch {
		return false;
	}
};

const hasCallableReviver = (args: readonly unknown[]): boolean =>
	args.some((argument) => typeof argument === 'function');

const finishNativeCall = (fn: unknown, result: unknown, args: readonly unknown[]): unknown => {
	if (fn === nativeResponseJson) {
		noteNativeJsonPromise(result);
		return result;
	}
	if (fn === nativeJsonParse && !hasCallableReviver(args)) {
		tagJsonParseResult(result);
	}
	return result;
};

export const invokeNativeJsonMethod = (
	receiver: unknown,
	fn: unknown,
	...args: unknown[]
): unknown => {
	jsonProducerStats.method += 1;
	const result = applyCall(fn, receiver, args);
	return finishNativeCall(fn, result, args);
};

export const tagJsonAwaitResult = (value: unknown, promise: unknown): unknown => {
	jsonProducerStats.await += 1;
	if (isNotedNativeJsonPromise(promise)) tagJsonParseResult(value);
	return value;
};

const emptyFrame = (): JsonAdoptFrame => ({
	fn: undefined,
	yielded: false,
	exited: false,
	adopted: true,
	bound: false,
	left: undefined,
	asyncPromise: undefined,
});

const discardUnboundFramesFor = (fn: object) => {
	for (const frame of adoptStack) {
		if (frame.fn !== fn || frame.bound || frame.adopted || !frame.exited) continue;
		frame.adopted = true;
	}
	pruneAdoptedFrames();
};

export const createJsonAdoptFrame = (fn?: object): JsonAdoptFrame => {
	if (!fn) return emptyFrame();
	discardUnboundFramesFor(fn);
	const frame: JsonAdoptFrame = {
		fn,
		yielded: false,
		exited: false,
		adopted: false,
		bound: false,
		left: undefined,
		asyncPromise: undefined,
	};
	adoptStack.push(frame);
	return frame;
};

const bindFrame = (frame: JsonAdoptFrame, value: object): void => {
	frame.asyncPromise = value;
	frame.bound = true;
	if (frame.left && frame.left !== value) linkNotedPromise(frame.left, value);
	if (isNotedNativeJsonPromise(frame.left) || isNotedNativeJsonPromise(value)) {
		noteNativeJsonPromise(value);
	}
	frame.adopted = true;
	pruneAdoptedFrames();
};

const bindByCallee = (value: object, callee: object): boolean => {
	for (let index = adoptStack.length - 1; index >= 0; index -= 1) {
		const frame = adoptStack[index];
		if (!frame || frame.adopted || frame.bound) continue;
		if (frame.fn !== callee) continue;
		bindFrame(frame, value);
		return true;
	}
	return false;
};

export const notifyJsonProducerLeave = (frame: JsonAdoptFrame, value: unknown): unknown => {
	frame.exited = true;
	if (isObject(value)) frame.left = value;
	if (isObject(value) && frame.asyncPromise && value !== frame.asyncPromise) {
		linkNotedPromise(value, frame.asyncPromise);
	}
	if (isNotedNativeJsonPromise(value) && frame.asyncPromise) {
		noteNativeJsonPromise(frame.asyncPromise);
	}
	return value;
};

export const notifyJsonProducerSuspend = (frame: JsonAdoptFrame): void => {
	frame.yielded = true;
};

export const notifyJsonProducerEnd = (frame: JsonAdoptFrame): void => {
	frame.exited = true;
	if (frame.bound || frame.left === undefined || !frame.fn) frame.adopted = true;
	pruneAdoptedFrames();
};

export const adoptAsyncJsonPromise = (value: unknown, callee?: unknown): unknown => {
	jsonProducerStats.adopt += 1;
	if (!isObject(value) || !isFn(callee)) return value;
	bindByCallee(value, callee);
	return value;
};

export const resetJsonProducerAdopt = (): void => {
	adoptStack.length = 0;
	jsonProducerStats.method = 0;
	jsonProducerStats.await = 0;
	jsonProducerStats.adopt = 0;
	jsonProducerStats.handle = 0;
};

export const passthroughAdopt = (value: unknown): unknown => value;

export const createProvenanceHandle = (fn?: unknown) => {
	jsonProducerStats.handle += 1;
	const frame = createJsonAdoptFrame(isFn(fn) ? fn : undefined);
	return {
		leave: (value: unknown) => notifyJsonProducerLeave(frame, value),
		end: () => {
			notifyJsonProducerEnd(frame);
		},
		suspend: (value: unknown) => {
			notifyJsonProducerSuspend(frame);
			return value;
		},
		resume: (value?: unknown) => value,
	};
};

export const passthroughProvenanceHandle = (_fn?: unknown) => ({
	leave: (value: unknown) => value,
	end: () => {},
	suspend: (value: unknown) => value,
	resume: (value?: unknown) => value,
});

export const passthroughNativeJsonMethod = (
	receiver: unknown,
	fn: unknown,
	...args: unknown[]
): unknown => applyCall(fn, receiver, args);

export const passthroughJsonAwait = (value: unknown, _promise?: unknown): unknown => value;
