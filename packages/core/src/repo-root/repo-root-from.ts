import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const isGitRoot = (dir: string) => existsSync(join(dir, '.git'));

const hasPackageJson = (dir: string) => existsSync(join(dir, 'package.json'));

/**
 * Resolve the repository (or package) root from a caller module URL.
 *
 * Walks up from the module file looking for a `.git` directory first (monorepo root).
 * Falls back to the topmost `package.json` found while walking up.
 */
export const repoRootFrom = (moduleUrl: string): string => {
	let current = resolve(dirname(fileURLToPath(moduleUrl)));
	let packageRoot: string | undefined;

	while (true) {
		if (isGitRoot(current)) return current;
		if (hasPackageJson(current)) packageRoot = current;

		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}

	return packageRoot ?? resolve(dirname(fileURLToPath(moduleUrl)));
};
