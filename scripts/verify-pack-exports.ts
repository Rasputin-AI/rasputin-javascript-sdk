import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
	PUBLISHABLE_PACKAGES,
	packageDir,
	readPackageJson,
	type SdkPackageJson,
	type SdkPackageName,
} from './sdk-packages';

const packageFiles = (pkg: SdkPackageJson): string[] =>
	Array.isArray(pkg.files)
		? pkg.files.filter((entry): entry is string => typeof entry === 'string')
		: [];

const exportTargets = (value: unknown): string[] => {
	if (typeof value === 'string') return [value];
	if (!value || typeof value !== 'object') return [];
	return Object.values(value).flatMap(exportTargets);
};

const publishedExportTargets = (pkg: SdkPackageJson): string[] => {
	if (!pkg.exports || typeof pkg.exports !== 'object') return [];
	return Object.values(pkg.exports as Record<string, unknown>).flatMap(exportTargets);
};

export const collectPackExportErrors = (name: SdkPackageName): string[] => {
	const pkg = readPackageJson(name);
	const files = packageFiles(pkg);
	const allowedRoots = new Set(files.map((entry) => entry.replace(/\/$/, '')));
	const errors: string[] = [];
	const dir = packageDir(name);

	for (const target of publishedExportTargets(pkg)) {
		if (!target.startsWith('./')) {
			errors.push(`@rasputin-ai/${name}: export target must be relative ("${target}")`);
			continue;
		}

		const relative = target.slice(2);
		const root = relative.split('/')[0] ?? '';
		if (relative.startsWith('src/')) {
			errors.push(`@rasputin-ai/${name}: export points at unpublished source "${target}"`);
		}
		if (!allowedRoots.has(root)) {
			errors.push(
				`@rasputin-ai/${name}: export "${target}" is outside publish files [${files.join(', ')}]`,
			);
		}
	}

	if (!existsSync(join(dir, 'README.md'))) {
		errors.push(`@rasputin-ai/${name}: missing README.md`);
	}

	return errors;
};

export const collectPackExportBuildErrors = (name: SdkPackageName): string[] => {
	const pkg = readPackageJson(name);
	const errors: string[] = [];
	const dir = packageDir(name);

	for (const target of publishedExportTargets(pkg)) {
		if (!target.startsWith('./')) continue;
		if (!existsSync(join(dir, target))) {
			errors.push(`@rasputin-ai/${name}: export "${target}" is missing on disk (run build)`);
		}
	}

	return errors;
};

export const collectAllPackExportErrors = (): string[] =>
	PUBLISHABLE_PACKAGES.flatMap((name) => collectPackExportErrors(name));

export const collectAllPackExportBuildErrors = (): string[] =>
	PUBLISHABLE_PACKAGES.flatMap((name) => collectPackExportBuildErrors(name));

if (import.meta.main) {
	const errors = [...collectAllPackExportErrors(), ...collectAllPackExportBuildErrors()];
	if (errors.length > 0) {
		for (const error of errors) console.error(error);
		process.exit(1);
	}
	console.log('SDK pack exports OK');
}
