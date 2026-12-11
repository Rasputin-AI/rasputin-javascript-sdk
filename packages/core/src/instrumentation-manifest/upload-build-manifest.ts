/** Uploads the manifest of an app that was instrumented while it was being built. */
import { resolveEndpointUrls } from '../create-client/resolve-endpoint-urls';
import type { InstrumentationManifestContent } from './instrumentation-manifest-types';
import { uploadInstrumentationManifest } from './upload-instrumentation-manifest';

const DEFAULT_API_URL = 'https://api.rasputinai.dev';

const projectApiKeyForUpload = (projectApiKey?: string): string =>
	(projectApiKey ?? process.env.RASPUTIN_PROJECT_API_KEY ?? '').trim();

const shouldSkipUpload = (key: string): boolean =>
	key.length === 0 || key.startsWith('rdn_') || key.includes('@');

export const uploadBuildManifest = async (input: {
	manifest: InstrumentationManifestContent;
	release: string;
	projectApiKey?: string;
	apiUrl?: string;
}): Promise<'uploaded' | 'skipped' | 'failed'> => {
	const key = projectApiKeyForUpload(input.projectApiKey);
	if (shouldSkipUpload(key)) return 'skipped';

	const { instrumentationManifestUrl } = resolveEndpointUrls(
		input.apiUrl ?? process.env.RASPUTIN_API_URL ?? DEFAULT_API_URL,
	);

	const result = await uploadInstrumentationManifest({
		url: instrumentationManifestUrl,
		projectApiKey: key,
		release: input.release,
		manifest: input.manifest,
		fetch: globalThis.fetch,
	});

	if (result.ok) return 'uploaded';

	console.warn('[rasputin] instrumentation manifest upload failed; the build still succeeded');
	return 'failed';
};
