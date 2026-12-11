/**
 * Instruments a server app while it is bundled, for Rolldown, tsdown, Vite and Rollup. Modules are
 * rewritten from their original source, so recordings do not depend on how the bundle is written.
 */
import { dirname, resolve } from 'node:path';
import { uploadBuildManifest } from '@rasputin-ai/core';
import { sdkPackageScopeRootFrom } from '../auto-instrumentation/sdk-source-boundary';
import { createBuildSettings } from './build-settings';
import { createBundledModules } from './bundled-modules';
import { applicationFileOf, instrumentModule } from './instrument-module';
import type { OutputSettings, RasputinBundlerPlugin } from './plugin-types';

export type { RasputinBundlerPlugin } from './plugin-types';

export type RasputinBundlerOptions = {
	enabled?: boolean;
	release: string;
	/** Secret project API key used to upload the instrumentation manifest. */
	projectApiKey?: string;
	apiUrl?: string;
};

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
			handler(code, id) {
				const filePath = applicationFileOf(id, excludedRoots);
				if (!filePath) return undefined;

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

			console.log(modules.summary());
			await uploadBuildManifest({
				manifest: modules.manifest(),
				release: options.release.trim(),
				projectApiKey: options.projectApiKey,
				apiUrl: options.apiUrl,
			});
		},
	};
};
