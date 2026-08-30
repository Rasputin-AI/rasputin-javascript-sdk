import type { TransportFetch } from '../transport/transport-types';

type AnnounceDeployOptions = {
	/** Full URL for `POST /deploy` (apps/api post-deploy.handler). */
	deployUrl: string;
	projectApiKey: string;
	environment: string;
	/** Commit SHA / release. Empty when it could not be detected. */
	release?: string;
	/** When false, no-op. Default true. */
	enabled?: boolean;
	fetch?: TransportFetch;
};

/**
 * Fire-and-forget deploy announcement so clean releases still land in `deploys`.
 * Never throws — init must not crash the host app on network failure.
 */
export const announceDeploy = async (
	options: AnnounceDeployOptions,
): Promise<'ok' | 'skipped' | 'failed'> => {
	if (options.enabled === false) return 'skipped';

	const release = options.release?.trim() ?? '';
	const environment = options.environment.trim();
	if (!environment) return 'skipped';

	const fetchFn = options.fetch ?? globalThis.fetch;

	try {
		const response = await fetchFn(options.deployUrl, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${options.projectApiKey}`,
				'Content-Type': 'application/json',
				Accept: 'application/json',
			},
			body: JSON.stringify({ release, environment }),
		});

		if (response.ok) return 'ok';
		return 'failed';
	} catch {
		return 'failed';
	}
};
