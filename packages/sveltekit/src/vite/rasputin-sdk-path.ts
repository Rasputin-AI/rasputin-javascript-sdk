import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RASPUTIN_PACKAGES = [
	'browser',
	'core',
	'node',
	'recorder',
	'instrumentation',
	'elysia',
	'sveltekit',
] as const;

const packageGroup = RASPUTIN_PACKAGES.join('|');

const scopedPackage = new RegExp(`(?:^|/)@rasputin-ai/(?:${packageGroup})(?:/|$)`);

// Vite flattenId turns @rasputin-ai/sveltekit/client into @rasputin-ai_sveltekit_client.js
// and may append a content hash: @rasputin-ai_node-abc123.js
const viteOptimizedDep = new RegExp(
	`(?:^|/)\\.vite/deps/@rasputin-ai_(?:${packageGroup})(?:_[A-Za-z0-9]+)*(?:-[A-Za-z0-9]+)?(?:\\.[cm]?js)?$`,
);

const packedTarballLayout = new RegExp(
	`(?:^|/)rasputin-ai-(?:${packageGroup})-\\d+\\.\\d+\\.\\d+[^/]*/(?:package/)?(?:src|dist)(?:/|$)`,
);

const foldDrive = (path: string): string =>
	/^[A-Za-z]:/.test(path) ? path[0]?.toLowerCase() + path.slice(1) : path;

const toPosix = (path: string): string => foldDrive(path.replaceAll('\\', '/'));

const stripFileUrl = (value: string): string => {
	if (!value.startsWith('file:')) return value;
	try {
		return fileURLToPath(value);
	} catch {
		return value.replace(/^file:\/\//, '');
	}
};

// `\\?\` contains `?`. Splitting queries first would leave only `\\`.
const stripWindowsNamespace = (value: string): string => {
	const unc = /^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)(.*)$/i.exec(value);
	if (unc?.[1]) return `\\\\${unc[1]}`;
	const extended = /^(?:\\\\\?\\|\/\/\?\/)(.*)$/.exec(value);
	if (extended?.[1]) return extended[1];
	return value;
};

export const modulePathAndQuery = (id: string): { path: string; query: string } => {
	let value = id;
	let query = '';
	if (value.startsWith('file:')) {
		try {
			const url = new URL(value);
			query = url.search.startsWith('?') ? url.search.slice(1) : url.search;
			value = fileURLToPath(url);
		} catch {
			value = stripFileUrl(value);
		}
	}
	value = stripWindowsNamespace(value);
	if (!query) {
		const separator = value.indexOf('?');
		if (separator >= 0) {
			query = value.slice(separator + 1);
			value = value.slice(0, separator);
		}
	}
	return { path: toPosix(value), query };
};

export const normalizeModulePath = (id: string): string => modulePathAndQuery(id).path;

const sveltekitPackageRoot = (): string | undefined => {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let step = 0; step < 8; step += 1) {
		try {
			const name = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name;
			if (name === '@rasputin-ai/sveltekit') return dir;
		} catch {}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
};

// Only this SDK checkout's packages/*/{src,dist}. A consumer folder named
// packages/core is not proof it belongs to Rasputin.
const workspaceSdkRoots = (): string[] => {
	const packageRoot = sveltekitPackageRoot();
	if (!packageRoot) return [];
	const packagesDir = dirname(packageRoot);
	if (basename(packagesDir) !== 'packages') return [];
	return RASPUTIN_PACKAGES.flatMap((name) => {
		const root = join(packagesDir, name);
		if (!existsSync(root)) return [];
		const posix = toPosix(root);
		return [`${posix}/src`, `${posix}/dist`];
	});
};

const workspaceRoots = workspaceSdkRoots();

const isUnder = (root: string, path: string): boolean =>
	path === root || path.startsWith(`${root}/`);

export const isRasputinSdkPath = (idOrPath: string): boolean => {
	const path = normalizeModulePath(idOrPath);
	if (!path) return false;
	if (scopedPackage.test(path) || viteOptimizedDep.test(path) || packedTarballLayout.test(path)) {
		return true;
	}
	return workspaceRoots.some((root) => isUnder(root, path));
};
