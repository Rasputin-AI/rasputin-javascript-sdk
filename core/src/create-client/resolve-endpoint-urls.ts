/** Production ingest API origin. Override via `apiUrl` for local / self-hosted. */
export const DEFAULT_API_URL = 'https://api.rasputinai.dev';

export const resolveEndpointUrls = (apiUrl = DEFAULT_API_URL) => {
	const base = apiUrl.replace(/\/+$/, '');
	return {
		ingestUrl: `${base}/ingest`,
		deployUrl: `${base}/deploy`,
		instrumentationManifestUrl: `${base}/instrumentationManifest`,
	};
};
