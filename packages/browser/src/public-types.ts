import type { RasputinEnvironment } from '@rasputin-ai/core';

/**
 * Public browser SDK types.
 *
 * Capture is bounded. Compile-time sensitive parameter names stay redacted.
 * DOM values, query-bearing URLs, accessors, and unknown or reactive objects
 * are not expanded. Custom redaction lists are not supported. Only a public
 * project DSN belongs in page JavaScript. Property-name redaction runs at ingest.
 */

export type RasputinBrowserOptions = {
	/**
	 * Public project DSN. Safe to include in frontend env.
	 * Blank, missing, or invalid values leave the SDK fully inert.
	 */
	dsn?: string;
	/**
	 * Where the error happened: `local`, `staging`, or `production`.
	 * Any other value, including missing or blank, leaves the SDK inert.
	 */
	environment: RasputinEnvironment;
	/**
	 * Source/deployment revision, usually a Git SHA. Not the browser
	 * compilation identity. Blank or whitespace leaves the SDK inert.
	 */
	release: string;
	/**
	 * Exact browser compilation identity. The Vite plugin generates this.
	 * Override only in tests; the caller then owns uniqueness.
	 */
	buildId?: string;
	/**
	 * Master on/off switch. `false` installs nothing and sends nothing.
	 * @default true
	 */
	enabled?: boolean;
	/**
	 * Rasputin API origin. Leave unset unless you self-host.
	 * Defaults to `https://api.rasputinai.dev`.
	 */
	apiUrl?: string;
	/**
	 * Print a configuration summary when setup succeeds. Failures always log.
	 * @default false
	 */
	logSuccess?: boolean;
	/**
	 * Observe `window` `error` and `unhandledrejection`. Default true.
	 */
	installGlobalHandlers?: boolean;
	/**
	 * When `true`, the ingest API also redacts PII such as names, emails, and
	 * phone numbers from stored runtime state. Authentication secrets are always
	 * redacted. Set to `false` to keep personal data in captured values.
	 *
	 * @default false
	 */
	scrubPII?: boolean;
};

export type RasputinBrowserTransportStats = {
	queued: number;
	enqueued: number;
	droppedIncoming: number;
	droppedQueued: number;
	droppedKeepalive: number;
	droppedTotal: number;
	flushesStarted: number;
	sendAttempts: number;
	sendRetries: number;
	batchesSucceeded: number;
	batchesDropped: number;
	batchesFailed: number;
	networkErrors: number;
	rateLimitedResponses: number;
	serverErrorResponses: number;
	lastFailureKind:
		| 'aborted'
		| 'network_error'
		| 'rate_limited'
		| 'server_error'
		| 'non_retryable_http'
		| 'too_large'
		| null;
	lastFailureStatusCode: number | null;
};

export type RasputinBrowserRecorderStats = {
	active: boolean;
	functionCallsObserved: number;
	functionCallsCaptured: number;
	successfulExecutionsDiscarded: number;
	errorSnapshots: number;
	capturedExecutions: number;
	degradedExecutions: number;
};

export type RasputinBrowserInstrumentationStats = {
	functions: number;
	full: number;
	structure: number;
	skip: number;
	reactiveSparse: number;
	verificationFailed: number;
};

export type RasputinBrowserClientStats = {
	enabled: boolean;
	release: string | null;
	buildId: string | null;
	transport: RasputinBrowserTransportStats;
	recorder: RasputinBrowserRecorderStats;
	instrumentation: RasputinBrowserInstrumentationStats;
};

export type RasputinBrowserConfiguration = {
	enabled: boolean;
	reason:
		| 'ok'
		| 'disabled'
		| 'missing_dsn'
		| 'invalid_dsn'
		| 'missing_release'
		| 'missing_environment'
		| 'invalid_environment'
		| 'unsupported_environment';
	recorder: 'active' | 'inert';
	handlersInstalled: boolean;
	ingestEnabled: boolean;
	release: string | null;
	buildId: string | null;
	/** Whether a compile id is present (`injected`) or was not supplied (`missing`). */
	buildIdentity: 'injected' | 'missing';
	environment: RasputinEnvironment | null;
};

export type RasputinBrowserClient = {
	captureException: (error: unknown) => void;
	flush: (timeoutMs?: number) => Promise<void>;
	close: () => Promise<void>;
	/** Recorder, transport, and compile counters for support and local debugging. */
	getStats: () => RasputinBrowserClientStats;
	/** Why the SDK is active or inert. Failures also print to the console. */
	verifyConfiguration: () => RasputinBrowserConfiguration;
};
