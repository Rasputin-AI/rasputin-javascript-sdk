import type { RasputinEnvironment } from '@rasputin-ai/core';

/**
 * Public browser configuration only. The privileged project key cannot appear
 * here, so it is structurally excluded from the client hook API.
 */
export type RasputinSvelteKitClientOptions = {
	dsn?: string;
	environment: RasputinEnvironment;
	release: string;
	buildId?: string;
	enabled?: boolean;
	apiUrl?: string;
	logSuccess?: boolean;
	installGlobalHandlers?: boolean;
	scrubPII?: boolean;
};
