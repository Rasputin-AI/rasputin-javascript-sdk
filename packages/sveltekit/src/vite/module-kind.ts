import { isRasputinSdkPath, modulePathAndQuery, normalizeModulePath } from './rasputin-sdk-path';

const isSvelteFilePath = (path: string): boolean =>
	path.endsWith('.svelte') || path.endsWith('.svelte.ts') || path.endsWith('.svelte.js');

export const isServerOnlyPath = (path: string): boolean =>
	path.includes('.server.') ||
	path.endsWith('+server.ts') ||
	path.endsWith('+server.js') ||
	path.includes('/hooks.server.');

export const isFrameworkGeneratedPath = (path: string): boolean =>
	path.includes('/.svelte-kit/') || path.includes('/node_modules/');

export const isJsModulePath = (path: string): boolean =>
	/\.[cm]?[jt]sx?$/.test(path) && !isSvelteFilePath(path);

export const isApplicationJsPath = (id: string, onlyIfPathIncludes?: string[]): boolean => {
	const path = normalizeModulePath(id);
	if (!path || path.includes('\0')) return false;
	if (isFrameworkGeneratedPath(path) || isRasputinSdkPath(path)) return false;
	if (path.includes('virtual:rasputin')) return false;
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

export const isBrowserClientEntry = (path: string): boolean => {
	const normalized = normalizeModulePath(path);
	if (normalized.includes('/vite/') || normalized.includes('virtual:rasputin')) return false;
	if (!isRasputinSdkPath(normalized)) return false;
	if (/\/rasputin-init\.[cm]?[jt]sx?$/.test(normalized)) return true;
	if (/(?:^|\/)@rasputin-ai\/browser(?:\/(?:dist\/)?index\.[cm]?[jt]sx?)?$/.test(normalized)) {
		return true;
	}
	if (/\/packages\/browser\/(?:src|dist)\/index\.[cm]?[jt]sx?$/.test(normalized)) return true;
	if (/(?:^|\/)@rasputin-ai\/sveltekit\/client(?:\/hooks\.[cm]?[jt]sx?)?$/.test(normalized)) {
		return true;
	}
	if (/\/packages\/sveltekit\/(?:src|dist)\/client\/hooks\.[cm]?[jt]sx?$/.test(normalized)) {
		return true;
	}
	return false;
};
