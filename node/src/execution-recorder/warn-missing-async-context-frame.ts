export const ASYNC_CONTEXT_FRAME_FLAG = '--experimental-async-context-frame';
export const ASYNC_CONTEXT_FRAME_WARNING_SUPPRESS_ENV =
	'RASPUTIN_SUPPRESS_ASYNC_CONTEXT_FRAME_WARNING';

const warnedSymbol = Symbol.for('rasputin.asyncContextFrameWarning');

const hasFlag = (execArgv: readonly string[], nodeOptions: string | undefined): boolean => {
	if (execArgv.includes(ASYNC_CONTEXT_FRAME_FLAG)) return true;
	if (!nodeOptions) return false;
	return nodeOptions.split(/\s+/).includes(ASYNC_CONTEXT_FRAME_FLAG);
};

export const missingAsyncContextFrameWarning = (runtime: {
	bun?: string;
	node?: string;
	execArgv: readonly string[];
	nodeOptions?: string;
}): string | undefined => {
	if (runtime.bun || !runtime.node) return undefined;
	const major = Number(runtime.node.split('.')[0]);
	if (!Number.isInteger(major) || major >= 24) return undefined;
	if (hasFlag(runtime.execArgv, runtime.nodeOptions)) return undefined;
	return `[rasputin] Node.js ${major} is running without ${ASYNC_CONTEXT_FRAME_FLAG}. AsyncLocalStorage is faster with that flag, which is the default on Node.js 24+. Start Node with ${ASYNC_CONTEXT_FRAME_FLAG}, or use Node.js 24 or newer. Set ${ASYNC_CONTEXT_FRAME_WARNING_SUPPRESS_ENV}=1 to hide this warning.`;
};

export const warnIfMissingAsyncContextFrame = (): void => {
	if (process.env[ASYNC_CONTEXT_FRAME_WARNING_SUPPRESS_ENV] === '1') return;
	if (Reflect.get(globalThis, warnedSymbol)) return;
	const message = missingAsyncContextFrameWarning({
		bun: process.versions.bun,
		node: process.versions.node,
		execArgv: process.execArgv,
		nodeOptions: process.env.NODE_OPTIONS,
	});
	if (!message) return;
	Reflect.set(globalThis, warnedSymbol, true);
	console.warn(message);
};
