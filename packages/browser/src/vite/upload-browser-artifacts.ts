import { encodeJsonRequestBody } from '@rasputin-ai/core';
import { contentHash, type LocalArtifacts } from './artifacts';

const DEFAULT_API_URL = 'https://api.rasputinai.dev';

export const uploadBrowserArtifacts = async (input: {
	artifacts: LocalArtifacts;
	release: string;
	projectApiKey?: string;
	apiUrl?: string;
	/** Overwrite an existing artifact for this buildId. Production uploads omit this. */
	replace?: boolean;
}): Promise<'uploaded' | 'duplicate' | 'conflict' | 'skipped' | 'failed'> => {
	const key = (input.projectApiKey ?? process.env.RASPUTIN_PROJECT_API_KEY ?? '').trim();
	if (key.length === 0 || key.startsWith('rdn_') || key.includes('@')) return 'skipped';
	const apiUrl = (input.apiUrl ?? process.env.RASPUTIN_API_URL ?? DEFAULT_API_URL).replace(
		/\/+$/,
		'',
	);
	try {
		const { body, gzip } = encodeJsonRequestBody({
			buildId: input.artifacts.buildId,
			release: input.release,
			contentHash: contentHash(input.artifacts),
			artifact: input.artifacts,
			...(input.replace === true ? { replace: true } : {}),
		});

		const response = await fetch(`${apiUrl}/browserArtifacts`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${key}`,
				'content-type': 'application/json',
				...(gzip ? { 'content-encoding': 'gzip' } : {}),
			},
			body,
		});
		if (response.status === 409) return 'conflict';
		if (response.status === 200 || response.status === 201) {
			const body: unknown = await response.json().catch(() => ({}));
			if (body && typeof body === 'object' && 'duplicate' in body && body.duplicate === true) {
				return 'duplicate';
			}
			return 'uploaded';
		}
		console.warn(
			`[rasputin] artifact upload failed (${response.status}); the build still succeeded`,
		);
		return 'failed';
	} catch {
		console.warn('[rasputin] artifact upload failed; the build still succeeded');
		return 'failed';
	}
};
