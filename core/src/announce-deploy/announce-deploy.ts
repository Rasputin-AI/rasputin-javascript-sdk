import { defaultIngestFetch } from '../transport/node-http-fetch';
import type { TransportFetch } from '../transport/transport-types';

type AnnounceDeployOptions = {
	/** Full URL for `POST /deploy` (apps/api post-deploy.handler). */
	deployUrl: string;
	projectApiKey: string;
	environment?: string | null;
	/** Commit SHA / release. Empty when it could not be detected. */
	release?: string;
	/** When false, no-op. Default true. */
	enabled?: boolean;
	fetch?: TransportFetch;
};

const trimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Fire-and-forget deploy announcement so clean releases still land in `deploys`.
 * Never throws or rejects — init must not crash the host app.
 */
export const announceDeploy = async (
	options: AnnounceDeployOptions,
): Promise<'ok' | 'skipped' | 'failed'> => {
	try {
		if (options.enabled === false) return 'skipped';

		const release = trimmedString(options.release);
		const environment = trimmedString(options.environment);
		if (!environment) return 'skipped';

		const fetchFn = options.fetch ?? defaultIngestFetch();
		const timeout = new AbortController();
		const timer = setTimeout(() => timeout.abort(), 2_000);
		timer.unref?.();

		try {
			const response = await fetchFn(options.deployUrl, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${options.projectApiKey}`,
					'Content-Type': 'application/json',
					Accept: 'application/json',
				},
				body: JSON.stringify({ release, environment }),
				signal: timeout.signal,
			});

			if (response.ok) return 'ok';
			return 'failed';
		} catch {
			return 'failed';
		} finally {
			clearTimeout(timer);
		}
	} catch {
		return 'failed';
	}
};
