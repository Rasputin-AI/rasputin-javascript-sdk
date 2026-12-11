/** Builds a copy of the fixture app the ways that Rasputin supports. */
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build as esbuild } from 'esbuild';
import { rolldown } from 'rolldown';
import { type Plugin as RollupPlugin, rollup } from 'rollup';
import { build as tsdown } from 'tsdown';
import { build as tsup } from 'tsup';
import ts from 'typescript';
import { build as vite6 } from 'vite';
import { build as vite8 } from 'vite8';
import { rasputin } from '../../src/bundler';
import { rasputin as rasputinEsbuild } from '../../src/bundler/esbuild';

export type BuildOptions = {
	minify?: boolean;
	/** Left out of the bundler's configuration when not given. */
	sourcemap?: boolean;
	projectApiKey?: string;
	/** As when it comes from an environment variable that is not set. */
	withoutRelease?: boolean;
};

export type Build = (project: string, options?: BuildOptions) => Promise<void>;

const releaseOf = ({ withoutRelease }: BuildOptions): string => {
	if (withoutRelease) return undefined as unknown as string;

	return 'abcdef0';
};

const pluginOptions = (options: BuildOptions) => ({
	release: releaseOf(options),
	projectApiKey: options.projectApiKey ?? '',
});

const plugin = (options: BuildOptions) => rasputin(pluginOptions(options));

const esbuildPlugin = (options: BuildOptions) => rasputinEsbuild(pluginOptions(options));

const sourcemapSetting = ({ sourcemap }: BuildOptions) => {
	if (sourcemap === undefined) return {};

	return { sourcemap };
};

export const temporaryDirectory = () => mkdtempSync(join(tmpdir(), 'rasputin-bundler-'));

export const copyFixtureApp = () => {
	const project = temporaryDirectory();
	cpSync(join(import.meta.dir, 'fixture-app'), project, { recursive: true });

	return project;
};

/** Compiles the workspace package with `tsc` and makes the app import that output instead. */
export const usePrebuiltPricing = (project: string) => {
	const pricing = join(project, 'packages/pricing');
	const program = ts.createProgram([join(pricing, 'src/price.ts')], {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		sourceMap: true,
		rootDir: join(pricing, 'src'),
		outDir: join(pricing, 'dist'),
		types: [],
	});
	program.emit();

	const main = join(project, 'src/main.ts');
	const source = readFileSync(main, 'utf8');
	writeFileSync(main, source.replace('pricing/src/price.ts', 'pricing/dist/price.js'));
};

/** What a slim production image holds: the bundle and `package.json`, without any source. */
export const deploy = (project: string) => {
	const directory = temporaryDirectory();
	mkdirSync(join(directory, 'dist'));
	cpSync(join(project, 'dist'), join(directory, 'dist'), { recursive: true });
	cpSync(join(project, 'package.json'), join(directory, 'package.json'));

	return directory;
};

export const entryOf = (directory: string) => {
	const dist = join(directory, 'dist');
	const entry = ['src/main.js', 'main.js', 'main.mjs', 'main.cjs'].find((file) =>
		existsSync(join(dist, file)),
	);
	if (!entry) throw new Error(`no entry in ${readdirSync(dist).join(', ')}`);

	return join(dist, entry);
};

const buildWithRolldown: Build = async (project, options = {}) => {
	const bundle = await rolldown({
		input: join(project, 'src/main.ts'),
		cwd: project,
		platform: 'node',
		plugins: [plugin(options)],
	});
	await bundle.write({
		dir: join(project, 'dist'),
		format: 'esm',
		minify: options.minify ?? false,
		...sourcemapSetting(options),
	});
	await bundle.close();
};

/** Rollup does not read TypeScript, so a real setup has a plugin like this one after ours. */
const stripTypes: RollupPlugin = {
	name: 'strip-types',
	transform(code, id) {
		const { outputText, sourceMapText } = ts.transpileModule(code, {
			fileName: id,
			compilerOptions: {
				target: ts.ScriptTarget.ES2022,
				module: ts.ModuleKind.ESNext,
				sourceMap: true,
			},
		});

		return { code: outputText, map: sourceMapText };
	},
};

const buildWithRollup: Build = async (project, options = {}) => {
	const bundle = await rollup({
		input: join(project, 'src/main.ts'),
		plugins: [plugin(options), stripTypes],
	});
	await bundle.write({ dir: join(project, 'dist'), format: 'esm', ...sourcemapSetting(options) });
	await bundle.close();
};

const viteConfig = (project: string, options: BuildOptions) => ({
	configFile: false as const,
	root: project,
	logLevel: 'silent' as const,
	plugins: [plugin(options)],
	build: {
		ssr: 'src/main.ts',
		outDir: 'dist',
		target: 'node22',
		minify: options.minify ?? false,
		...sourcemapSetting(options),
	},
});

const buildWithVite6: Build = async (project, options = {}) => {
	await vite6(viteConfig(project, options));
};

const buildWithVite8: Build = async (project, options = {}) => {
	await vite8(viteConfig(project, options));
};

const buildWithTsdown: Build = async (project, options = {}) => {
	await tsdown({
		config: false,
		cwd: project,
		entry: ['src/main.ts'],
		outDir: 'dist',
		platform: 'node',
		logLevel: 'silent',
		minify: options.minify ?? false,
		plugins: [plugin(options)],
		...sourcemapSetting(options),
	});
};

const buildWithEsbuild: Build = async (project, options = {}) => {
	await esbuild({
		absWorkingDir: project,
		entryPoints: ['src/main.ts'],
		outdir: 'dist',
		bundle: true,
		platform: 'node',
		format: 'esm',
		logLevel: 'silent',
		minify: options.minify ?? false,
		plugins: [esbuildPlugin(options)],
		...sourcemapSetting(options),
	});
};

/** Writes CommonJS, which is what tsup does unless told otherwise. */
const buildWithTsup: Build = async (project, options = {}) => {
	await tsup({
		config: false,
		entry: { main: join(project, 'src/main.ts') },
		outDir: join(project, 'dist'),
		silent: true,
		minify: options.minify ?? false,
		esbuildPlugins: [esbuildPlugin(options)],
		...sourcemapSetting(options),
	});
};

export const bundlers = {
	rolldown: buildWithRolldown,
	rollup: buildWithRollup,
	'vite 6': buildWithVite6,
	'vite 8': buildWithVite8,
	tsdown: buildWithTsdown,
	esbuild: buildWithEsbuild,
	tsup: buildWithTsup,
};
