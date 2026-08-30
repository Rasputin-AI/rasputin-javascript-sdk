import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export type SourceLocator = {
	packageName?: string;
	packageRelativePath: string;
	/** Filled only after the backend verifies this path against the exact Git release. */
	repositoryPath?: string;
};

export type SourcePosition = SourceLocator & {
	line?: number;
	column?: number;
};

export type RuntimeFunctionDefinition = {
	functionId: string;
	name: string;
	source?: SourcePosition;
};

type PackageBoundary = {
	root: string;
	name?: string;
};

const packageBoundaryByDirectory = new Map<string, PackageBoundary | null>();

const toPosix = (path: string) => path.replaceAll('\\', '/');

const physicalPath = (file: string): string => {
	if (!file.startsWith('file://')) return resolve(file);
	try {
		return fileURLToPath(file);
	} catch {
		return resolve(file.replace(/^file:\/\//, ''));
	}
};

const readPackageBoundary = (directory: string): PackageBoundary | null => {
	const visited: string[] = [];
	let current = resolve(directory);

	while (true) {
		const cached = packageBoundaryByDirectory.get(current);
		if (cached !== undefined) {
			for (const path of visited) packageBoundaryByDirectory.set(path, cached);
			return cached;
		}

		visited.push(current);
		const packageJson = resolve(current, 'package.json');
		if (existsSync(packageJson)) {
			let name: string | undefined;
			try {
				const parsed = JSON.parse(readFileSync(packageJson, 'utf8')) as { name?: unknown };
				if (typeof parsed.name === 'string' && parsed.name.trim()) name = parsed.name.trim();
			} catch {
				// A malformed package file must not stop the user's application from loading.
			}
			const boundary = { root: current, ...(name ? { name } : {}) };
			for (const path of visited) packageBoundaryByDirectory.set(path, boundary);
			return boundary;
		}

		const parent = dirname(current);
		if (parent === current) {
			for (const path of visited) packageBoundaryByDirectory.set(path, null);
			return null;
		}
		current = parent;
	}
};

/**
 * Describe a source file using deploy-stable package identity. Production images often omit the
 * repository root, so absolute container paths are deliberately never part of the wire contract.
 */
export const sourceLocatorFromFile = (file: string): SourceLocator | undefined => {
	if (!file || /^(node:|bun:|https?:|webpack:|blob:|data:|native$)/i.test(file)) return undefined;
	const absolute = physicalPath(file.split('?')[0] ?? file);
	const boundary = readPackageBoundary(dirname(absolute));
	if (!boundary) return undefined;

	const fromPackage = relative(boundary.root, absolute);
	if (
		!fromPackage ||
		fromPackage === '..' ||
		fromPackage.startsWith(`..${sep}`) ||
		isAbsolute(fromPackage)
	) {
		return { packageRelativePath: basename(absolute) };
	}

	return {
		...(boundary.name ? { packageName: boundary.name } : {}),
		packageRelativePath: toPosix(fromPackage),
	};
};

export const sourceLocatorKey = (source: SourceLocator): string =>
	`${source.packageName ?? ''}\0${source.packageRelativePath}`;

export const runtimeFunctionId = (
	definition: Omit<RuntimeFunctionDefinition, 'functionId'>,
): string => {
	const source = definition.source;
	const identity = [
		definition.name,
		source?.packageName ?? '',
		source?.packageRelativePath ?? '',
		String(source?.line ?? ''),
		String(source?.column ?? ''),
	].join('\0');
	return `rf_${createHash('sha256').update(identity).digest('base64url').slice(0, 24)}`;
};

export const sourceDisplayPath = (source: SourceLocator): string =>
	source.repositoryPath ?? source.packageRelativePath;

export const resetSourceIdentityCache = (): void => {
	packageBoundaryByDirectory.clear();
};
