/**
 * Vite types hooks with a plugin `this`, or as `{ handler, order }`.
 * These hooks do not read `this` except generateBundle's environment name,
 * which tests do not need.
 */
type UnknownHook = (...args: unknown[]) => unknown;

const hookFunction = (hook: unknown): UnknownHook | undefined => {
	if (typeof hook === 'function') return hook as UnknownHook;
	if (hook && typeof hook === 'object' && 'handler' in hook) {
		const handler = Reflect.get(hook, 'handler');
		if (typeof handler === 'function') return handler as UnknownHook;
	}
	return undefined;
};

export const callPluginHook = <Args extends unknown[], Result>(
	hook: unknown,
	...args: Args
): Result => {
	const fn = hookFunction(hook);
	if (!fn) throw new Error('missing plugin hook');
	return fn(...args) as Result;
};

export const applyPluginHook = (hook: unknown, thisArg: object, args: unknown[]): unknown => {
	const fn = hookFunction(hook);
	if (!fn) throw new Error('missing plugin hook');
	return Reflect.apply(fn, thisArg, args);
};
