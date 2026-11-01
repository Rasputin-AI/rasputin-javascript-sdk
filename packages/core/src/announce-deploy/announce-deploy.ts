import type { RasputinEnvironment } from '../environment';
import { defaultIngestFetch } from '../transport/node-http-fetch';
import type { TransportFetch } from '../transport/transport-types';

type AnnounceDeployOptions = {
	/** Full URL for `POST /deploy` (apps/api post-deploy.handler). */
	deployUrl: string;
	projectApiKey: string;
	environment: RasputinEnvironment;
	/** Commit SHA / release. Empty when it could not be detected. */
	release: string;
	/** When false, no-op. Default true. */
	enabled?: boolean;
	fetch?: TransportFetch;
};

const trimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const ANNOUNCE_ATTEMPTS = 5;
const ANNOUNCE_RETRY_MS = 3_000;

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
		const environment = options.environment;

		const fetchFn = options.fetch ?? defaultIngestFetch();
		const timeout = new AbortController();
		const timer = setTimeout(() => timeout.abort(), 5_000);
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

/**
 * Retry a failed announce without holding a short-lived process open.
 * Our API that reports to itself often misses the first POST while the new
 * process is starting or still out of the load balancer.
 */
export const scheduleAnnounceDeploy = (options: AnnounceDeployOptions): void => {
	const attempt = (remaining: number) => {
		void announceDeploy(options)
			.then((result) => {
				if (result !== 'failed' || remaining <= 1) return;
				const timer = setTimeout(() => attempt(remaining - 1), ANNOUNCE_RETRY_MS);
				timer.unref?.();
			})
			.catch(() => {});
	};

	attempt(ANNOUNCE_ATTEMPTS);
};
