/** Tells the user what was instrumented, and Rasputin which source files that was. */
import { uploadBuildManifest } from '@rasputin-ai/core';
import type { createBundledModules } from './bundled-modules';
import type { RasputinBundlerOptions } from './plugin-types';

export const reportBuild = async (
	modules: ReturnType<typeof createBundledModules>,
	options: RasputinBundlerOptions,
) => {
	console.log(modules.summary());

	await uploadBuildManifest({
		manifest: modules.manifest(),
		release: options.release.trim(),
		projectApiKey: options.projectApiKey,
		apiUrl: options.apiUrl,
	});
};
