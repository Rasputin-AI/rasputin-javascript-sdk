import {
	INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
	type InstrumentationManifestContent,
	resolveEndpointUrls,
	sourceLocatorKey,
	uploadInstrumentationManifest,
} from '@rasputin-ai/core';
import type { TargetState } from './target-state';

const DEFAULT_API_URL = 'https://api.rasputinai.dev';

const projectApiKeyForUpload = (projectApiKey?: string): string =>
	(projectApiKey ?? process.env.RASPUTIN_PROJECT_API_KEY ?? '').trim();

const shouldSkipUpload = (key: string): boolean =>
	key.length === 0 || key.startsWith('rdn_') || key.includes('@');

const packageNameOf = (plan: readonly unknown[]): string | undefined => {
	const value = plan[2];
	return typeof value === 'string' && value ? value : undefined;
};

const packagePathOf = (plan: readonly unknown[]): string | undefined => {
	const value = plan[3];
	return typeof value === 'string' && value ? value : undefined;
};

export const snapshotServerInstrumentationManifest = (
	state: TargetState,
): InstrumentationManifestContent => {
	const sources = new Map<string, InstrumentationManifestContent['sources'][number]>();

	for (const delta of state.deltas.values()) {
		for (const fn of delta.functions) {
			const packageRelativePath = packagePathOf(fn.plan);
			if (!packageRelativePath) continue;
			const packageName = packageNameOf(fn.plan);
			const source = {
				packageRelativePath,
				...(packageName ? { packageName } : {}),
			};
			const key = sourceLocatorKey(source);
			if (sources.has(key)) continue;
			sources.set(key, source);
		}
	}

	return {
		schema_version: INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
		sources: [...sources.values()],
	};
};

export const uploadServerBuildManifest = async (input: {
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
