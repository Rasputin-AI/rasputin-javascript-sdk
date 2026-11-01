import { isRasputinEnvironment, type RasputinEnvironment } from '../environment';
import { parseReleaseSha } from '../parse-release-sha';
import type { RasputinClient } from './create-client-types';
import { parseDsn } from './parse-dsn';

type ClientActivationOptions = {
	enabled?: boolean;
	dsn?: string;
	projectApiKey?: string;
	apiUrl?: string;
	release: string;
	environment: unknown;
};

export type ClientActivation =
	| { enabled: false }
	| {
			enabled: true;
			ingestToken: string;
			projectApiKey: string;
			apiUrl: string;
			release: string;
			environment: RasputinEnvironment;
	  };

export const resolveClientActivation = (options: ClientActivationOptions): ClientActivation => {
	if (options.enabled === false) return { enabled: false };
	const parsed = parseDsn(options.dsn);
	if (!parsed) return { enabled: false };
	const projectApiKey =
		typeof options.projectApiKey === 'string' ? options.projectApiKey.trim() : '';
	if (!projectApiKey) return { enabled: false };
	const release = parseReleaseSha(options.release);
	if (!release) return { enabled: false };
	if (!isRasputinEnvironment(options.environment)) return { enabled: false };
	const apiUrl = typeof options.apiUrl === 'string' ? options.apiUrl.trim() : '';
	return {
		enabled: true,
		ingestToken: parsed.publicKey,
		projectApiKey,
		apiUrl: apiUrl || parsed.apiUrl,
		release,
		environment: options.environment,
	};
};

export const isClientEnabled = (options: ClientActivationOptions): boolean =>
	resolveClientActivation(options).enabled;

export const noopClient = (): RasputinClient => ({
	captureException: () => {},
	flush: async () => {},
	close: async () => {},
	getStats: () => ({
		transport: {
			queued: 0,
			enqueued: 0,
			droppedIncoming: 0,
			droppedQueued: 0,
			droppedTotal: 0,
			flushesStarted: 0,
			flushesJoined: 0,
			sendAttempts: 0,
			sendRetries: 0,
			batchReplays: 0,
			batchesSucceeded: 0,
			batchesDropped: 0,
			batchesFailed: 0,
			flushTimeouts: 0,
			networkErrors: 0,
			rateLimitedResponses: 0,
			serverErrorResponses: 0,
			lastFailureKind: null,
			lastFailureStatusCode: null,
		},
	}),
});
