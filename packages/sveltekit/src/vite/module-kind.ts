import { isRasputinSdkPath, modulePathAndQuery, normalizeModulePath } from './rasputin-sdk-path';

const isSvelteFilePath = (path: string): boolean =>
	path.endsWith('.svelte') || path.endsWith('.svelte.ts') || path.endsWith('.svelte.js');

const isFrameworkGeneratedPath = (path: string): boolean =>
	path.includes('/.svelte-kit/') || path.includes('/node_modules/');

const isJsModulePath = (path: string): boolean =>
	/\.[cm]?[jt]sx?$/.test(path) && !isSvelteFilePath(path);

export const isApplicationJsPath = (id: string, onlyIfPathIncludes?: string[]): boolean => {
	const path = normalizeModulePath(id);
	if (!path || path.includes('\0')) return false;
	if (isFrameworkGeneratedPath(path) || isRasputinSdkPath(path)) return false;
	if (isSvelteFilePath(path)) return false;
	if (onlyIfPathIncludes && onlyIfPathIncludes.length > 0) {
		if (!onlyIfPathIncludes.some((segment) => path.includes(segment.replaceAll('\\', '/')))) {
			return false;
		}
	}
	return isJsModulePath(path);
};

export const isCompiledSveltePath = (id: string, onlyIfPathIncludes?: string[]): boolean => {
	const { path, query } = modulePathAndQuery(id);
	if (!isSvelteFilePath(path)) return false;
	if (isRasputinSdkPath(path) || isFrameworkGeneratedPath(path) || path.includes('\0')) {
		return false;
	}
	if (query.includes('type=style') || query.includes('type=preprocessed')) return false;
	if (onlyIfPathIncludes && onlyIfPathIncludes.length > 0) {
		if (!onlyIfPathIncludes.some((segment) => path.includes(segment.replaceAll('\\', '/')))) {
			return false;
		}
	}
	return true;
};
