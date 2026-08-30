import { repoRootFrom } from './repo-root-from';

/** Prefer an explicit root; otherwise walk up from the caller module URL. */
export const resolveRepoRoot = (options: {
	repoRoot?: string;
	moduleUrl?: string;
}): string | undefined => {
	const repoRoot = options.repoRoot?.trim();
	if (repoRoot) return repoRoot;
	const moduleUrl = options.moduleUrl?.trim();
	if (moduleUrl) return repoRootFrom(moduleUrl);
	return undefined;
};
