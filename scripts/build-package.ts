import { readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { $ } from 'bun';
import * as esbuild from 'esbuild';

const packageDir = resolve(process.argv[2] ?? '.');
const scriptsDir = join(import.meta.dir);
const typescriptBin = resolve(scriptsDir, '../node_modules/typescript/bin/tsc');
const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
	dependencies?: Record<string, string>;
	exports?: Record<string, { import?: string }>;
	peerDependencies?: Record<string, string>;
};

const external = [
	...Object.keys(pkg.dependencies ?? {}),
	...Object.keys(pkg.peerDependencies ?? {}),
];

await $`bun ${join(scriptsDir, 'generate-sdk-meta.ts')} ${packageDir}`;
rmSync(join(packageDir, 'dist'), { recursive: true, force: true });
await $`bun ${typescriptBin} -p ${join(packageDir, 'tsconfig.build.json')}`;

const entryPoints = Object.fromEntries(
	Object.entries(pkg.exports ?? {}).flatMap(([subpath, target]) => {
		if (!target.import?.startsWith('./dist/') || !target.import.endsWith('.js')) return [];
		const outputName = subpath === '.' ? 'index' : subpath.replace(/^\.\//, '');
		return [
			[
				outputName,
				join(packageDir, target.import.replace('./dist/', 'src/').replace(/\.js$/, '.ts')),
			],
		];
	}),
);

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
