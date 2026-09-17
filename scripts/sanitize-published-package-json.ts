import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';

const BACKUP_NAME = 'package.json.publish-backup';

const DEPENDENCY_FIELDS = [
	'dependencies',
	'devDependencies',
	'optionalDependencies',
	'peerDependencies',
] as const;

const PRIVATE_WORKSPACE_PACKAGES = new Set([
	'@rasputin-ai/instrumentation',
	'@rasputin-ai/recorder',
]);

type DependencyMap = Record<string, string>;

const isDependencyMap = (value: unknown): value is DependencyMap =>
	!!value && typeof value === 'object' && !Array.isArray(value);

const isWorkspaceRange = (range: string): boolean => range.startsWith('workspace:');

export const sanitizePublishedPackageJson = <T extends Record<string, unknown>>(pkg: T): T => {
	const next = { ...pkg };
	for (const field of DEPENDENCY_FIELDS) {
		const deps = next[field];
		if (!isDependencyMap(deps)) continue;
		const cleaned = Object.fromEntries(
			Object.entries(deps).filter(
				([name, range]) => !isWorkspaceRange(range) && !PRIVATE_WORKSPACE_PACKAGES.has(name),
			),
		);
		if (Object.keys(cleaned).length === 0) {
			Reflect.deleteProperty(next, field);
		} else {
			Reflect.set(next, field, cleaned);
		}
	}
	return next;
};

export const collectPublishedPackageMetadataErrors = (pkg: Record<string, unknown>): string[] => {
	const name = typeof pkg.name === 'string' ? pkg.name : 'package';
	const errors: string[] = [];
	for (const field of DEPENDENCY_FIELDS) {
		const deps = pkg[field];
		if (!isDependencyMap(deps)) continue;
		for (const [dep, range] of Object.entries(deps)) {
			if (isWorkspaceRange(range)) {
				errors.push(`${name} ${field}.${dep} uses ${range}`);
			}
			if (PRIVATE_WORKSPACE_PACKAGES.has(dep)) {
				errors.push(`${name} ${field} must not reference private ${dep}`);
			}
		}
	}
	if (JSON.stringify(pkg).includes('workspace:')) {
		errors.push(`${name} published package.json still contains a workspace: range`);
	}
	return errors;
};

export const readPackedPackageJson = async (tarball: string): Promise<Record<string, unknown>> => {
	const output = await $`tar -xOf ${tarball} package/package.json`.text();
	return JSON.parse(output) as Record<string, unknown>;
};

const packageJsonPath = (directory: string) => join(directory, 'package.json');
const backupPath = (directory: string) => join(directory, BACKUP_NAME);

export const applyPublishedPackageJson = (directory: string): void => {
	const manifest = packageJsonPath(directory);
	const backup = backupPath(directory);
	if (!existsSync(backup)) copyFileSync(manifest, backup);
	const original = JSON.parse(readFileSync(backup, 'utf8')) as Record<string, unknown>;
	writeFileSync(
		manifest,
		`${JSON.stringify(sanitizePublishedPackageJson(original), null, '\t')}\n`,
	);
};

export const restorePublishedPackageJson = (directory: string): void => {
	const backup = backupPath(directory);
	if (!existsSync(backup)) return;
	copyFileSync(backup, packageJsonPath(directory));
	rmSync(backup);
};

if (import.meta.main) {
	const action = process.argv[2];
	if (action === 'apply') {
		applyPublishedPackageJson(process.cwd());
	} else if (action === 'restore') {
		restorePublishedPackageJson(process.cwd());
	} else {
		console.error('usage: sanitize-published-package-json.ts apply|restore');
		process.exit(1);
	}
}
