import type { RequestContext } from '../create-ingest-event/create-ingest-event-types';
import type { RuntimeExecutionState } from '../create-ingest-event/runtime-execution-state-types';
import type { RasputinEnvironment } from '../environment';
import type { TransportFetch, TransportStats } from '../transport/transport-types';
import type { ErrorObservation, RuntimeStateUnavailable } from './error-observation';

type RasputinBaseOptions = {
	/**
	 * Public ingest DSN from project settings. Required for runtime reporting.
	 * Safe to include in application config. An empty or invalid value makes
	 * the SDK fully inert.
	 */
	dsn: string;

	/**
	 * Secret project API key for privileged operations such as deploy
	 * announcement and instrumentation manifest upload. Required. An empty
	 * value makes the SDK fully inert. Do not put this in frontend code.
	 */
	projectApiKey: string;

	/**
	 * Where the error happened: `local`, `staging`, or `production`.
	 * Shown in the UI and used when grouping errors.
	 * Any other value, including missing or blank, leaves the SDK fully inert.
	 */
	environment: RasputinEnvironment;

	/**
	 * Git commit SHA for this deploy. Links errors to a release so you can see
	 * what shipped when something broke.
	 *
	 * Pass the git commit SHA in `RasputinInit`. On common hosts you can use
	 * that platform's commit SHA variable instead of setting `RASPUTIN_RELEASE`:
	 * `release: process.env.VERCEL_GIT_COMMIT_SHA!`
	 *
	 * Empty, whitespace-only, or non-SHA values make the SDK fully inert — the
	 * same as a blank API key. Must be 7–40 hex chars.
	 */
	release: string;

	/**
	 * Master on/off switch. When `false`, nothing is captured or sent and no
	 * process handlers are installed. A blank `dsn`, `projectApiKey`, or
	 * `release` is also inert.
	 * Useful for local dev or tests without removing init code.
	 *
	 * @default true
	 */
	enabled?: boolean;

	/**
	 * Print a configuration summary when setup succeeds. Failures always log.
	 * Set to `true` to log successful setup.
	 *
	 * @default false
	 */
	logSuccess?: boolean;

	/**
	 * Rasputin API origin. Leave this unset unless you self-host or point at a
	 * non-production environment. Defaults to `https://api.rasputinai.dev`.
	 */
	apiUrl?: string;

	/**
	 * Folder of this service inside the Git repo, such as `apps/api`.
	 * Only needed in a monorepo when the same relative path exists in more than
	 * one package. Use a repo-relative path, not a Docker or container path.
	 */
	sourceRoot?: string;

	/**
	 * Map each package's `package.json` `"name"` to its folder in the Git repo,
	 * such as `{ "@acme/api": "apps/api" }`. Use when several packages share the
	 * same relative file paths.
	 */
	sourceRoots?: Record<string, string>;

	/**
	 * Absolute path to the project folder on this machine. Stack traces then
	 * show `src/app.ts` instead of `/var/app/src/app.ts`.
	 * Prefer `moduleUrl: import.meta.url` unless you need to set the folder yourself.
	 */
	repoRoot?: string;

	/**
	 * Pass `import.meta.url` from the file that calls `RasputinInit`.
	 * Stack traces then show project-relative paths.
	 */
	moduleUrl?: string;

	/**
	 * When `true`, the ingest API also redacts PII such as names, emails, and
	 * phone numbers from stored runtime state. Authentication secrets are always
	 * redacted. Set to `false` to keep personal data in captured values.
	 *
	 * @default false
	 */
	scrubPII?: boolean;
};

/**
 * Options passed to `RasputinInit` / `createClient`.
 *
 * Typical setup — call once at startup, then let the SDK capture errors for you:
 *
 * ```ts
 * RasputinInit({
 *   dsn: process.env.RASPUTIN_DSN!,
 *   projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *   environment: 'production',
 *   release: process.env.RASPUTIN_RELEASE!,
 * });
 * ```
 *
 * Pass `moduleUrl: import.meta.url` if you want stack traces to use project-relative paths.
 * In a monorepo, set `sourceRoot` or `sourceRoots` only if Rasputin cannot tell which
 * package a recorded file belongs to.
 */
export type RasputinOptions = RasputinBaseOptions;

/**
 * Extra context for a captured error.
 * Framework plugins (Elysia, SvelteKit, etc.) fill `request` automatically for route failures.
 *
 * Runtime evidence is attached only from an explicit `runtimeState`, an
 * `observation` minted at a trusted boundary, or `runtimeStateUnavailable`.
 * Bare `captureException(error)` reports the exception and does not attach
 * ambient execution state.
 */
export type CaptureContext = {
	/**
	 * HTTP details for API errors. Pass manually in `try/catch` when you handle
	 * a request yourself; omit for background jobs and scripts.
	 * These are event labels. They never select or relabel a live recording.
	 */
	request?: RequestContext;
	/**
	 * Call history already materialized for this capture, or
	 * `runtimeStateUnavailable` when an upstream layer decided there is no
	 * trustworthy execution evidence. That decision is terminal.
	 */
	runtimeState?: RuntimeExecutionState | RuntimeStateUnavailable;
	/**
	 * Opaque handle from a trusted observation (`scope.observeError` or an
	 * instrumented throw). Retrieval materializes only that occurrence.
	 */
	observation?: ErrorObservation;
};

export type RasputinClientStats = {
	/** How many events this process has queued, sent, retried, or dropped since it started. */
	transport: TransportStats;
};

/**
 * Client returned by `RasputinInit` / `createClient`.
 *
 * Most apps only need `captureException` in `try/catch`. Uncaught errors and
 * framework route failures are handled by the Node/Elysia integrations.
 * Events are sent in the background — you do not need to call `flush` on every error.
 */
export type RasputinClient = {
	/**
	 * Report an error to Rasputin.
	 *
	 * Safe to call from `try/catch` or anywhere you handle failures manually.
	 * Never throws. Duplicate bursts are deduplicated server-side.
	 *
	 * Bare `captureException(error)` reports the exception only. It does not
	 * attach the current async-local execution. Pass `observation` from
	 * `scope.observeError(error)` when the failure was observed in a known
	 * request, job, or other execution.
	 *
	 * @param error — `Error`, rejected value, or any thrown value
	 * @param context — optional HTTP labels and/or a trusted observation
	 */
	captureException: (error: unknown, context?: CaptureContext) => void;

	/**
	 * Wait for queued events to be sent now.
	 *
	 * **When you need this:** short-lived processes (scripts, CLI, serverless)
	 * that may exit before the background sender runs. Call before `process.exit`
	 * or at the end of a Lambda handler.
	 *
	 * **When you can skip this:** long-running servers — events flush automatically
	 * every few seconds and on shutdown signals.
	 *
	 * @param timeoutMs — max time to wait for the API (including retries). Default `10000`.
	 * Use a low value (e.g. `300`) in serverless so you do not block the response.
	 */
	flush: (timeoutMs?: number) => Promise<void>;

	/**
	 * Flush pending events and shut down the background sender.
	 *
	 * Call on graceful shutdown (SIGTERM, server `close`, test teardown).
	 * After `close`, the client stops sending — create a new client if you restart.
	 */
	close: () => Promise<void>;

	/** Counters for this process since it started. They reset when the process restarts. */
	getStats: () => RasputinClientStats;
};

/** Integration configuration shared with official runtime and framework packages. */
export type CreateClientHooks = {
	fetch?: TransportFetch;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	sdkVersion?: string;
	sdkName?: string;
	/** Extra ingest redaction keys, copied once from `executionRecorder.redactKeys`. */
	redactKeys?: string[];
	resolveObservation?: (observation: ErrorObservation) => RuntimeExecutionState | undefined;
};
