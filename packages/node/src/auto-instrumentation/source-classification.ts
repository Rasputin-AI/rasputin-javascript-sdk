/**
 * Runtime loaders observe every module in a process, including dependencies and generated framework
 * output. Instrumenting those modules would add noise, increase overhead, and make SDK internals
 * recursively instrument themselves, so both runtime adapters share this conservative ownership
 * policy. Build output is optional because Node commonly executes `dist`, while Bun commonly loads
 * application source directly and cannot delegate after a matching `onLoad` hook.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';

export type ApplicationSourceOptions = {
	rootDir?: string;
	include?: RegExp;
	exclude?: RegExp;
	/** Physical package roots owned by the instrumentation runtime itself. */
	excludedRoots?: readonly string[];
	includeBuildOutput?: boolean;
};

const sourceExtension = /\.[cm]?[jt]sx?$/i;
const alwaysExcludedDirectory =
	/(^|[\\/])(node_modules|coverage|generated|\.git|\.next|\.svelte-kit|\.output|\.vercel|\.rasputin|\.turbo|\.yarn|\.pnpm|\.bun)([\\/]|$)/;
const buildOutputDirectory = /(^|[\\/])(dist|build|out)([\\/]|$)/;

const matches = (pattern: RegExp, value: string): boolean => {
	pattern.lastIndex = 0;
	const result = pattern.test(value);
	pattern.lastIndex = 0;
	return result;
};

const isWithinRoot = (filePath: string, root: string): boolean => {
	const fromRoot = relative(resolve(root), filePath);
	return (
		fromRoot === '' ||
		(!fromRoot.startsWith(`..${sep}`) && fromRoot !== '..' && !isAbsolute(fromRoot))
	);
};

export const isApplicationSource = (
	filePath: string,
	options: ApplicationSourceOptions = {},
): boolean => {
	const absolutePath = resolve(filePath);
	if (!sourceExtension.test(absolutePath) || alwaysExcludedDirectory.test(absolutePath))
		return false;
	if (options.includeBuildOutput !== true && buildOutputDirectory.test(absolutePath)) return false;
	if (options.excludedRoots?.some((root) => isWithinRoot(absolutePath, root))) return false;
	if (options.exclude && matches(options.exclude, absolutePath)) return false;
	if (options.include && !matches(options.include, absolutePath)) return false;

	if (options.rootDir) {
		if (!isWithinRoot(absolutePath, options.rootDir)) return false;
	}

	return true;
};
