/**
 * Instruments a server app while it is bundled, for Rolldown, tsdown, Vite and Rollup. Modules are
 * rewritten from their original source, so recordings do not depend on how the bundle is written.
 */
import { dirname, resolve } from 'node:path';
import { sdkPackageScopeRootFrom } from '../auto-instrumentation/sdk-source-boundary';
import { createBuildSettings } from './build-settings';
import { createBundledModules } from './bundled-modules';
import { applicationFileOf, instrumentModule, isLoadedAsScript } from './instrument-module';
import type { OutputSettings, RasputinBundlerOptions, RasputinBundlerPlugin } from './plugin-types';
import { reportBuild } from './report-build';

const outputDirectoryOf = (options: OutputSettings, workingDirectory: string): string =>
	resolve(workingDirectory, options.dir ?? dirname(options.file ?? '.'));

export const rasputin = (options: RasputinBundlerOptions): RasputinBundlerPlugin => {
	if (options.enabled === false) return { name: 'rasputin' };

	const settings = createBuildSettings();
	const modules = createBundledModules();
	const excludedRoots = [sdkPackageScopeRootFrom(import.meta.url)];
	let workingDirectory = process.cwd();
	let reported = false;

	return {
		name: 'rasputin',
		enforce: 'pre',
		apply: 'build',

		// Vite builds the browser app in an environment of its own, which must be left alone.
		applyToEnvironment(environment) {
			return environment.name !== 'client';
		},

		config(config) {
			if (!config.build?.ssr) return undefined;

			return settings.vite(this, config);
		},

		tsdownConfig(config) {
			return settings.tsdown(config);
		},

		buildStart(inputOptions) {
			// Rolldown passes `cwd` here but leaves it out of its types.
			workingDirectory = (inputOptions as { cwd?: string }).cwd ?? process.cwd();
			reported = false;
		},

		transform: {
			order: 'pre',
			handler(code, id, module) {
				// Only Rolldown says how it is loading the module, and leaves that out of Rollup's types.
				const { moduleType } = (module ?? {}) as { moduleType?: string };
				const filePath = applicationFileOf(id, excludedRoots);
				if (!filePath || !isLoadedAsScript(moduleType)) return undefined;

				const instrumented = instrumentModule(code, filePath);
				modules.add(filePath, instrumented?.functions ?? []);
				if (!instrumented) return undefined;

				return { code: instrumented.code, map: instrumented.map as never };
			},
		},

		outputOptions(outputOptions) {
			return settings.output(this, outputOptions);
		},

		generateBundle(outputOptions, bundle) {
			const outputDirectory = outputDirectoryOf(outputOptions, workingDirectory);
			modules.annotateSourceMaps(outputDirectory, bundle);
		},

		// Runs once per output format, but the app only needs to be reported once.
		async writeBundle() {
			if (reported) return;
			reported = true;

			await reportBuild(modules, options);
		},
	};
};
