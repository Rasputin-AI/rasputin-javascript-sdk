// Compiled-output folders are never the project. Using one as the root makes
// source files look like they live outside the app.
const BUILD_OUTPUT_SEGMENTS = new Set(['dist', 'build', 'out', '.next', 'coverage']);

let warnedSuspicious = false;

const BANNER = '======== [rasputin] WARNING';

/** Reset per-process warning state (for testing only). */
export const resetRepoRootSetupWarnings = () => {
	warnedSuspicious = false;
};

const looksLikeBuildOutputRoot = (root: string): boolean => {
	const posix = root.replaceAll('\\', '/').replace(/\/+$/, '');
	return posix.split('/').some((segment) => BUILD_OUTPUT_SEGMENTS.has(segment));
};

export const warnIfSuspiciousRepoRoot = (root: string) => {
	if (warnedSuspicious || !looksLikeBuildOutputRoot(root)) return;
	warnedSuspicious = true;
	console.warn(
		`\n\n${BANNER}: this looks like a build folder, not your project ========\n` +
			`Rasputin thinks your project is here:\n  ${root}\n\n` +
			"That's usually compiled output (dist, build, .next, …), not the folder\n" +
			'you write code in. Error locations in the dashboard will be wrong.\n\n' +
			'Point Rasputin at the folder you open in your editor.\n\n' +
			'Easiest fix — from the file where you call RasputinInit:\n\n' +
			'  moduleUrl: import.meta.url\n\n' +
			'Or set repoRoot yourself.\n' +
			'======================================================================\n',
	);
};
