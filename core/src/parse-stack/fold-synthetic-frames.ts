/**
 * Drop only frames Rasputin can name as its own. Customer functions named
 * `run` / `Object.run` stay. Raw `error.stack` may still show `__rasputinShell__`.
 */
export type FoldableFrame = {
	function?: string;
	file?: string;
	generated?: { file: string };
};

const RASPUTIN_SHELL_PREFIX = '__rasputinShell__';
const RASPUTIN_HANDLE_RUN_PREFIX = '__rasputinHandleRun__';

const frameFile = (frame: FoldableFrame): string =>
	(frame.file ?? frame.generated?.file ?? '').replaceAll('\\', '/');

const functionName = (frame: FoldableFrame): string => frame.function ?? '';

const coreFunctionName = (name: string): string =>
	name
		.trim()
		.replace(/^(async|new|get|set|bound)\s+/, '')
		.replace(/^Object\./, '');

export const isRasputinShellFrame = (name: string | undefined): boolean =>
	typeof name === 'string' && coreFunctionName(name).startsWith(RASPUTIN_SHELL_PREFIX);

export const isRasputinHandleRunFrame = (name: string | undefined): boolean =>
	typeof name === 'string' && coreFunctionName(name).startsWith(RASPUTIN_HANDLE_RUN_PREFIX);

const isEngineAsyncStoreFile = (file: string): boolean =>
	/^(node:|bun:)/i.test(file) &&
	/async[_-]?hooks|async_local_storage|async_context_frame/i.test(file);

const isInternalAsyncStoreFrame = (frame: FoldableFrame): boolean => {
	const name = functionName(frame);
	const file = frameFile(frame);
	if (name === 'AsyncLocalStorage.run') return true;
	if ((name === 'run' || name === 'Object.run') && isEngineAsyncStoreFile(file)) return true;
	return false;
};

const isSyntheticRasputinFrame = (frame: FoldableFrame): boolean => {
	const name = functionName(frame);
	if (isRasputinShellFrame(name) || isRasputinHandleRunFrame(name)) return true;
	return isInternalAsyncStoreFrame(frame);
};

export const foldSyntheticFrames = <T extends FoldableFrame>(frames: readonly T[]): T[] => {
	const filtered = frames.filter((frame) => !isSyntheticRasputinFrame(frame));
	if (filtered.length > 0) return filtered;
	const withoutInternals = frames.filter((frame) => !isInternalAsyncStoreFrame(frame));
	return withoutInternals.length > 0 ? withoutInternals : [...frames];
};
