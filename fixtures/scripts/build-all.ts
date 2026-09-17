import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { $ } from 'bun';
import * as esbuild from 'esbuild';

const fixtureRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const sdkRoot = join(fixtureRoot, '..');
const dist = join(fixtureRoot, 'dist');
const vendorRoot = join(dist, 'vendor', '@rasputin-ai');
const typescriptCli = join(sdkRoot, 'node_modules/typescript/bin/tsc');

const clean = (name: string) => {
	const dir = join(dist, name);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	return dir;
};

const stripSourceMapComment = (file: string) => {
	const source = readFileSync(file, 'utf8');
	writeFileSync(file, source.replace(/\n\/\/# sourceMappingURL=.*$/m, '\n'));
};

const buildVendorSdk = async () => {
	rmSync(vendorRoot, { recursive: true, force: true });
	const coreOut = join(vendorRoot, 'core');
	const nodeOut = join(vendorRoot, 'node');
	mkdirSync(coreOut, { recursive: true });
	mkdirSync(nodeOut, { recursive: true });

	await esbuild.build({
		entryPoints: [join(sdkRoot, 'packages/core/src/index.ts')],
		outfile: join(coreOut, 'index.js'),
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'es2022',
		logLevel: 'silent',
	});

	writeFileSync(
		join(coreOut, 'package.json'),
		JSON.stringify({
			name: '@rasputin-ai/core',
			type: 'module',
			exports: { '.': './index.js' },
		}),
	);

	await esbuild.build({
		entryPoints: [join(sdkRoot, 'packages/node/src/index.ts')],
		outfile: join(nodeOut, 'index.js'),
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'es2022',
		external: ['@rasputin-ai/core'],
		logLevel: 'silent',
	});

	writeFileSync(
		join(nodeOut, 'package.json'),
		JSON.stringify({
			name: '@rasputin-ai/node',
			type: 'module',
			exports: { '.': './index.js' },
			dependencies: { '@rasputin-ai/core': 'file:../core' },
		}),
	);
};

const installVendorModules = (outDir: string) => {
	const target = join(outDir, 'node_modules', '@rasputin-ai');
	rmSync(target, { recursive: true, force: true });
	mkdirSync(target, { recursive: true });
	cpSync(join(vendorRoot, 'core'), join(target, 'core'), { recursive: true });
	cpSync(join(vendorRoot, 'node'), join(target, 'node'), { recursive: true });
};

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await buildVendorSdk();
// bun-native must resolve a consumer-style install. This replaces workspace
// @rasputin-ai links; publish/release reinstalls before auto-instrumentation.
installVendorModules(fixtureRoot);

await $`bun build ${join(fixtureRoot, 'src/index.ts')} --target=bun --outdir ${join(dist, 'bun-nomap')}`.cwd(
	fixtureRoot,
);

await $`bun build ${join(fixtureRoot, 'src/index.ts')} --target=bun --outdir ${join(dist, 'bun-map')} --sourcemap=linked`.cwd(
	fixtureRoot,
);

await $`bun build ${join(fixtureRoot, 'src/index.ts')} --target=bun --outdir ${join(dist, 'bun-inline')} --sourcemap=inline`.cwd(
	fixtureRoot,
);

const tscNomap = clean('tsc-nomap');
await $`bun ${typescriptCli} -p ${join(fixtureRoot, 'tsconfig.build.json')} --sourceMap false --outDir ${tscNomap}`.cwd(
	fixtureRoot,
);
installVendorModules(tscNomap);

const tscMap = clean('tsc-map');
await $`bun ${typescriptCli} -p ${join(fixtureRoot, 'tsconfig.build.json')} --sourceMap true --outDir ${tscMap}`.cwd(
	fixtureRoot,
);
installVendorModules(tscMap);

const tscInline = clean('tsc-inline');
await $`bun ${typescriptCli} -p ${join(fixtureRoot, 'tsconfig.build.json')} --inlineSourceMap true --sourceMap false --outDir ${tscInline}`.cwd(
	fixtureRoot,
);
installVendorModules(tscInline);

const esbuildOut = clean('esbuild-map');
await esbuild.build({
	entryPoints: [join(fixtureRoot, 'src/index.ts')],
	bundle: true,
	platform: 'node',
	format: 'esm',
	outfile: join(esbuildOut, 'index.js'),
	sourcemap: true,
	target: 'es2022',
	logLevel: 'silent',
});

const esbuildExternal = clean('esbuild-external');
const esbuildExternalEntry = join(esbuildExternal, 'index.js');
await esbuild.build({
	entryPoints: [join(fixtureRoot, 'src/index.ts')],
	bundle: true,
	platform: 'node',
	format: 'esm',
	outfile: esbuildExternalEntry,
	sourcemap: true,
	target: 'es2022',
	logLevel: 'silent',
});
stripSourceMapComment(esbuildExternalEntry);

console.log('fixture variants built under dist/');
