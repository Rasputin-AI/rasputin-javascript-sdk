/**
 * Instruments a server app while esbuild or tsup bundles it. Modules are rewritten from their
 * original source, so recordings do not depend on how the bundle is written.
 */
import { readFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { sdkPackageScopeRootFrom } from '../auto-instrumentation/sdk-source-boundary';
import { createBuildSettings } from './build-settings';
import { createBundledModules } from './bundled-modules';
import { withRenamedClasses } from './class-names';
import { type BuildOutputs, outputsOf } from './esbuild-outputs';
import { applicationFileOf, instrumentModule } from './instrument-module';
import type {
	EsbuildBuild,
	EsbuildLoader,
	RasputinBundlerOptions,
	RasputinEsbuildPlugin,
} from './plugin-types';
import { reportBuild } from './report-build';

export type { RasputinBundlerOptions, RasputinEsbuildPlugin } from './plugin-types';

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const SCRIPT_MAP = /\.[cm]?js\.map$/;

const LOADERS: Record<string, EsbuildLoader> = {
	'.js': 'js',
	'.mjs': 'js',
	'.cjs': 'js',
	'.jsx': 'jsx',
	'.ts': 'ts',
	'.mts': 'ts',
	'.cts': 'ts',
	'.tsx': 'tsx',
};

/** The build may have chosen a loader of its own, such as `jsx` for `.js` files. */
const loaderOf = (filePath: string, chosen: Record<string, string> = {}): EsbuildLoader => {
	const extension = extname(filePath);

	return (chosen[extension] ?? LOADERS[extension]) as EsbuildLoader;
};

export const rasputin = (options: RasputinBundlerOptions): RasputinEsbuildPlugin => {
	if (options.enabled === false) return { name: 'rasputin', setup: () => {} };

	// Shared between builds, because tsup runs one for every output format.
	const settings = createBuildSettings();
	const modules = createBundledModules();
	const excludedRoots = [sdkPackageScopeRootFrom(import.meta.url)];
	let reported = false;

	const instrument = (build: EsbuildBuild) => {
		build.onLoad({ filter: SCRIPT_FILE, namespace: 'file' }, async ({ path }) => {
			const filePath = applicationFileOf(path, excludedRoots);
			if (!filePath) return undefined;

			const instrumented = instrumentModule(await readFile(filePath, 'utf8'), filePath);
			modules.add(filePath, instrumented?.functions ?? []);
			if (!instrumented) return undefined;

			const loader = loaderOf(filePath, build.initialOptions.loader);

			return { contents: instrumented.code, loader };
		});
	};

	const annotateSourceMaps = (outputs: BuildOutputs) => {
		for (const mapPath of outputs.paths.filter((path) => SCRIPT_MAP.test(path))) {
			const mapDirectory = dirname(mapPath);
			const code = outputs.read(mapPath.slice(0, -'.map'.length));
			const map = modules.annotateSourceMap(outputs.read(mapPath), mapDirectory);

			outputs.write(mapPath, withRenamedClasses(code, map, mapDirectory));
		}
	};

	return {
		name: 'rasputin',
		setup(build) {
			// A browser build is the frontend, which must be left alone.
			if (build.initialOptions.platform === 'browser') return;

			settings.esbuild(build.initialOptions);
			instrument(build);

			build.onStart(() => {
				reported = false;
			});

			build.onEnd(async (result) => {
				if (result.errors.length > 0) return;

				const workingDirectory = build.initialOptions.absWorkingDir ?? process.cwd();
				annotateSourceMaps(outputsOf(result, workingDirectory));

				if (reported) return;
				reported = true;

				await reportBuild(modules, options);
			});
		},
	};
};
