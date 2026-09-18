import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { $ } from 'bun';
import * as esbuild from 'esbuild';

const packageDir = resolve(process.argv[2] ?? '.');
const scriptsDir = join(import.meta.dir);
const sdkRoot = join(scriptsDir, '..');
const typescriptBin = resolve(scriptsDir, '../node_modules/typescript/bin/tsc');
const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
	name?: string;
	dependencies?: Record<string, string>;
	exports?: Record<string, { import?: string }>;
	peerDependencies?: Record<string, string>;
};

const external = [
	...Object.keys(pkg.dependencies ?? {}),
	...Object.keys(pkg.peerDependencies ?? {}),
];

await $`bun ${join(scriptsDir, 'generate-sdk-meta.ts')} ${packageDir}`;
if (
	pkg.name === '@rasputin-ai/node' ||
	pkg.name === '@rasputin-ai/browser' ||
	pkg.name === '@rasputin-ai/sveltekit'
) {
	await $`bun ${typescriptBin} -p tsconfig.build.json`.cwd(join(sdkRoot, 'packages/core'));
	await $`bun ${typescriptBin} -p tsconfig.build.json`.cwd(join(sdkRoot, 'packages/recorder'));
	await $`bun ${typescriptBin} -p tsconfig.build.json`.cwd(
		join(sdkRoot, 'packages/instrumentation'),
	);
}
if (pkg.name === '@rasputin-ai/sveltekit') {
	await $`bun ${typescriptBin} -p tsconfig.build.json`.cwd(join(sdkRoot, 'packages/node'));
	await $`bun ${typescriptBin} -p tsconfig.build.json`.cwd(join(sdkRoot, 'packages/browser'));
}
rmSync(join(packageDir, 'dist'), { recursive: true, force: true });
await $`bun ${typescriptBin} -p ${join(packageDir, 'tsconfig.build.json')}`;

const entryPoints = Object.fromEntries(
	Object.entries(pkg.exports ?? {}).flatMap(([, target]) => {
		if (!target.import?.startsWith('./dist/') || !target.import.endsWith('.js')) return [];
		const outputName = target.import.replace(/^\.\/dist\//, '').replace(/\.js$/, '');
		return [
			[
				outputName,
				join(packageDir, target.import.replace('./dist/', 'src/').replace(/\.js$/, '.ts')),
			],
		];
	}),
);

const declarationFiles = (directory: string): string[] => {
	const found: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			found.push(...declarationFiles(path));
			continue;
		}
		if (entry.name.endsWith('.d.ts')) found.push(path);
	}
	return found;
};

const omitPrivateInstrumentationDeclarations = (distDir: string) => {
	for (const file of declarationFiles(distDir)) {
		if (!readFileSync(file, 'utf8').includes('@rasputin-ai/instrumentation')) continue;
		rmSync(file, { force: true });
		rmSync(`${file}.map`, { force: true });
	}
	const leaked = declarationFiles(distDir).filter((file) =>
		readFileSync(file, 'utf8').includes('@rasputin-ai/instrumentation'),
	);
	if (leaked.length > 0) {
		throw new Error(
			`Published declarations still import @rasputin-ai/instrumentation:\n${leaked.join('\n')}`,
		);
	}
};

if (pkg.name === '@rasputin-ai/browser') {
	const runtimeEntry = entryPoints.index;
	const viteEntry = entryPoints['vite/index'];
	if (runtimeEntry) {
		await esbuild.build({
			entryPoints: { index: runtimeEntry },
			outdir: join(packageDir, 'dist'),
			bundle: true,
			platform: 'browser',
			format: 'esm',
			target: 'es2022',
			external: ['bun'],
			alias: {
				'@rasputin-ai/core': join(scriptsDir, 'browser-core-entry.ts'),
			},
			logLevel: 'silent',
		});
	}
	if (viteEntry) {
		await esbuild.build({
			entryPoints: { 'vite/index': viteEntry },
			outdir: join(packageDir, 'dist'),
			bundle: true,
			platform: 'node',
			format: 'esm',
			target: 'es2022',
			external: [...external, 'bun', 'vite', 'typescript'],
			logLevel: 'silent',
		});
	}
} else if (pkg.name === '@rasputin-ai/sveltekit') {
	const runtimeEntry = entryPoints.index;
	const clientEntry = entryPoints['client/hooks'];
	const viteEntry = entryPoints['vite/index'];
	const nodeEntry = entryPoints['runtime/node'];
	if (runtimeEntry) {
		await esbuild.build({
			entryPoints: { index: runtimeEntry },
			outdir: join(packageDir, 'dist'),
			bundle: true,
			platform: 'neutral',
			format: 'esm',
			target: 'es2022',
			external: [...external, 'bun', '@sveltejs/kit', 'svelte', '$app/environment'],
			logLevel: 'silent',
		});
	}
	if (clientEntry) {
		await esbuild.build({
			entryPoints: { 'client/hooks': clientEntry },
			outdir: join(packageDir, 'dist'),
			bundle: true,
			platform: 'browser',
			format: 'esm',
			target: 'es2022',
			external: [...external, 'bun', '@sveltejs/kit', 'svelte'],
			logLevel: 'silent',
		});
	}
	if (viteEntry) {
		await esbuild.build({
			entryPoints: { 'vite/index': viteEntry },
			outdir: join(packageDir, 'dist'),
			bundle: true,
			platform: 'node',
			format: 'esm',
			target: 'es2022',
			external: [...external, 'bun', 'vite', 'typescript', '@sveltejs/kit', 'svelte'],
			logLevel: 'silent',
		});
	}
	if (nodeEntry) {
		await esbuild.build({
			entryPoints: { 'runtime/node': nodeEntry },
			outdir: join(packageDir, 'dist'),
			bundle: true,
			platform: 'node',
			format: 'esm',
			target: 'es2022',
			external: [...external, 'bun'],
			logLevel: 'silent',
		});
	}
	omitPrivateInstrumentationDeclarations(join(packageDir, 'dist'));
} else {
	await esbuild.build({
		entryPoints,
		outdir: join(packageDir, 'dist'),
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'es2022',
		external: [...external, 'bun'],
		logLevel: 'silent',
	});
}
