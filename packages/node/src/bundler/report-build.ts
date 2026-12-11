/** Tells the user what was instrumented, and Rasputin which source files that was. */
import { uploadBuildManifest } from '@rasputin-ai/core';
import type { createBundledModules } from './bundled-modules';
import type { RasputinBundlerOptions } from './plugin-types';

export const reportBuild = async (
	modules: ReturnType<typeof createBundledModules>,
	options: RasputinBundlerOptions,
) => {
	console.log(modules.summary());

	// Often an environment variable, which a build on a developer's machine does not have.
	const release = options.release?.trim();
	if (!release) {
		console.warn('[rasputin] no release given, so the instrumentation manifest was not uploaded');
		return;
	}

	await uploadBuildManifest({
		manifest: modules.manifest(),
		release,
		projectApiKey: options.projectApiKey,
		apiUrl: options.apiUrl,
	});
};
