import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SDK_ROOT = join(import.meta.dir, '..');

const SDK_MANIFEST = join(SDK_ROOT, 'package.json');

export const PUBLISHABLE_PACKAGES = [
	'core',
	'node',
	'elysia',
	'express',
	'fastify',
	'hono',
	'koa',
	'sveltekit',
] as const;

export type SdkPackageName = (typeof PUBLISHABLE_PACKAGES)[number];

export type SdkPackageJson = {
	name: string;
	version: string;
	dependencies?: Record<string, string>;
	[key: string]: unknown;
};

export const packageDir = (name: SdkPackageName) => join(SDK_ROOT, 'packages', name);

export const readPackageJson = (name: SdkPackageName): SdkPackageJson => {
	const path = join(packageDir(name), 'package.json');
	return JSON.parse(readFileSync(path, 'utf8')) as SdkPackageJson;
};

export const writePackageJson = (name: SdkPackageName, pkg: SdkPackageJson) => {
	const path = join(packageDir(name), 'package.json');
	writeFileSync(path, `${JSON.stringify(pkg, null, '\t')}\n`, 'utf8');
};

export const readSdkManifest = (): { version: string } =>
	JSON.parse(readFileSync(SDK_MANIFEST, 'utf8')) as { version: string };

export const writeSdkManifestVersion = (version: string) => {
	const manifest = JSON.parse(readFileSync(SDK_MANIFEST, 'utf8')) as Record<string, unknown>;
	manifest.version = version;
	writeFileSync(SDK_MANIFEST, `${JSON.stringify(manifest, null, '\t')}\n`, 'utf8');
};
