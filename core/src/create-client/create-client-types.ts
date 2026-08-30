import type { RequestContext } from '../create-ingest-event/create-ingest-event-types';
import type { RuntimeExecutionState } from '../create-ingest-event/runtime-execution-state-types';
import type { TransportFetch, TransportStats } from '../transport/transport-types';

type RasputinBaseOptions = {
	/** Project API key from the Rasputin dashboard. Required to send events. */
	projectApiKey: string;

	/**
	 * Where the error happened — e.g. `production`, `staging`, `preview`.
	 * Shown in the UI and used when grouping errors.
	 */
	environment: string;

	/**
	 * Git commit SHA for this deploy. Links errors to a release so you can see
	 * what shipped when something broke.
	 *
	 * Set `RASPUTIN_RELEASE` in your deploy environment and pass:
	 * `release: process.env.RASPUTIN_RELEASE!`
	 *
	 * When blank, Rasputin reads `RASPUTIN_RELEASE`, then platform vars
	 * (`VERCEL_GIT_COMMIT_SHA`, etc.), then `.git` HEAD. Must be 7–40 hex chars.
	 */
	release: string;

	/**
	 * Master on/off switch. When `false`, nothing is captured or sent.
	 * Useful for local dev or tests without removing init code.
	 *
	 * @default true
	 */
	enabled?: boolean;

	/**
	 * Print a configuration summary when setup succeeds. Failures always log.
	 * Set to `false` to keep production logs quiet.
	 *
	 * @default true
	 */
	logSuccess?: boolean;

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
};

/**
 * Options passed to `RasputinInit` / `createClient`.
 *
 * Typical setup — call once at startup, then let the SDK capture errors for you:
 *
 * ```ts
 * RasputinInit({
 *   projectApiKey: 'rp_…',      // from your Rasputin project settings
 *   environment: 'production',  // e.g. production | staging | preview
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
 * Framework plugins (Elysia, etc.) fill `request` automatically for route failures.
 */
export type CaptureContext = {
	/**
	 * HTTP details for API errors. Pass manually in `try/catch` when you handle
	 * a request yourself; omit for background jobs and scripts.
	 */
	request?: RequestContext;
	/** Runtime state supplied by a framework/runtime integration. */
	runtimeState?: RuntimeExecutionState;
};

export type RasputinClientStats = {
	/** Process-local transport counters. Cumulative counters reset when the process restarts. */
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
	 * @param error — `Error`, rejected value, or any thrown value
	 * @param context — optional HTTP context (`method`, route pattern, status)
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

	/** Return a cheap, read-only snapshot of process-local operational safety counters. */
	getStats: () => RasputinClientStats;
};

/** Integration configuration shared with official runtime and framework packages. */
export type CreateClientHooks = {
	fetch?: TransportFetch;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	sdkVersion?: string;
	sdkName?: string;
};
