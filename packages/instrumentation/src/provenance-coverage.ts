/**
 * Decides whether a module gets full tracing, provenance-only, or nothing.
 * Uncovered dependencies fail closed: JSON provenance is not invented.
 */
export type ModuleProvenanceCoverage = 'full' | 'provenance' | 'none';

export type DependencyCoverage = 'none' | 'provenance' | 'full';

const isRasputinSdkPath = (path: string): boolean =>
	path.includes('/@rasputin-ai/') ||
	path.includes('/recorder/src/') ||
	path.includes('/recorder/dist/') ||
	path.includes('/instrumentation/src/') ||
	path.includes('/instrumentation/dist/') ||
	path.includes('/browser/src/') ||
	path.includes('/browser/dist/') ||
	path.includes('/core/src/') ||
	path.includes('/core/dist/') ||
	path.includes('/node/src/') ||
	path.includes('/elysia/src/') ||
	path.includes('/sveltekit/src/') ||
	path.includes('/sveltekit/dist/');

const isBundledDependencyPath = (path: string): boolean =>
	/(^|\/)node_modules\//.test(path) ||
	path.includes('/.vite/deps/') ||
	path.includes('node_modules/.vite/deps/');

export const coverageForModule = (
	filePath: string,
	options?: {
		provenanceDependencies?: boolean;
		dependencyCoverage?: DependencyCoverage;
		skipPaths?: readonly string[];
	},
): ModuleProvenanceCoverage => {
	const path = filePath.replaceAll('\\', '/');
	if (!path || path.includes('\0')) return 'none';
	if (options?.skipPaths?.some((segment) => path.includes(segment.replaceAll('\\', '/')))) {
		return 'none';
	}
	if (isRasputinSdkPath(path)) return 'none';
	if (isBundledDependencyPath(path)) {
		const mode =
			options?.dependencyCoverage ??
			(options?.provenanceDependencies === true ? 'provenance' : 'none');
		if (mode === 'full') return 'full';
		if (mode === 'provenance') return 'provenance';
		return 'none';
	}
	return 'full';
};
