import { join } from 'node:path';
import { $ } from 'bun';
import { collectLockstepErrors } from './check-lockstep-versions';
import {
	PUBLISHABLE_PACKAGES,
	packageDir,
	readPackageJson,
	SDK_ROOT,
	type SdkPackageName,
	writePackageJson,
	writeSdkManifestVersion,
} from './sdk-packages';

type BumpKind = 'patch' | 'minor' | 'major';

const bumpSemver = (version: string, kind: BumpKind): string => {
	const parts = version.split('.').map((part) => Number(part));
	if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) {
		throw new Error(`invalid semver: ${version}`);
	}
	const [major, minor, patch] = parts as [number, number, number];
	if (kind === 'major') return `${major + 1}.0.0`;
	if (kind === 'minor') return `${major}.${minor + 1}.0`;
	return `${major}.${minor}.${patch + 1}`;
};

const parseArg = (arg: string | undefined): BumpKind | string => {
	if (arg === 'patch' || arg === 'minor' || arg === 'major') return arg;
	if (arg && /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(arg)) return arg;
	throw new Error('usage: bump-sdk-version.ts <patch|minor|major|x.y.z|x.y.z-beta.N>');
};

const syncPackage = (name: SdkPackageName, version: string) => {
	const pkg = readPackageJson(name);
	pkg.version = version;

	if (name === 'node') {
		pkg.dependencies = { ...pkg.dependencies, '@rasputin-ai/core': version };
	}
	if (name === 'elysia') {
		pkg.dependencies = {
			...pkg.dependencies,
			'@rasputin-ai/core': version,
			'@rasputin-ai/node': version,
		};
	}
	if (name === 'sveltekit') {
		pkg.dependencies = {
			...pkg.dependencies,
			'@rasputin-ai/browser': version,
			'@rasputin-ai/core': version,
			'@rasputin-ai/node': version,
		};
	}

	writePackageJson(name, pkg);
};

const arg = parseArg(process.argv[2]);
const current = readPackageJson('core').version;
const next =
	typeof arg === 'string' && arg.includes('.') ? arg : bumpSemver(current, arg as BumpKind);

for (const name of PUBLISHABLE_PACKAGES) {
	syncPackage(name, next);
}
writeSdkManifestVersion(next);

const errors = collectLockstepErrors();
if (errors.length > 0) {
	for (const error of errors) console.error(error);
	process.exit(1);
}

const generateMeta = join(SDK_ROOT, 'scripts/generate-sdk-meta.ts');

for (const name of PUBLISHABLE_PACKAGES) {
	await $`bun ${generateMeta} ${packageDir(name)}`;
}

console.log(`SDK version ${current} → ${next}`);
