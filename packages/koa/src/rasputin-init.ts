/**
 * Koa owns a reliable middleware lifecycle, so this integration records the full middleware
 * chain without replacing the app's response. Request bodies are captured only when a body
 * parser has already populated `ctx.request.body`.
 */
import type { RasputinNodeClient, RasputinNodeOptions } from '@rasputin-ai/node';
import { createRasputinRuntime } from '@rasputin-ai/node/internal';
import type { Middleware } from 'koa';
import { createKoaMiddleware } from './http-middleware';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

export type RasputinKoaOptions = RasputinNodeOptions;

export type RasputinKoa = {
	/** Use this for `captureException`, `flush`, and wrapping background jobs. */
	client: RasputinNodeClient;
	/** Register with `app.use(middleware)` before every other middleware, including error handlers. */
	middleware: Middleware;
};

/** @internal Test seams omitted from the published declaration surface. */
type RasputinKoaHooks = {
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	installGlobalHandlers?: boolean;
};

/**
 * Boot Rasputin for Koa 2 and 3: process handlers plus one request middleware.
 *
 * Never throws into the host app.
 *
 * @example
 * const { client, middleware } = RasputinInit({
 *   dsn: process.env.RASPUTIN_DSN!,
 *   projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *   release: process.env.RASPUTIN_RELEASE!,
 *   environment: 'production',
 * });
 *
 * app.use(middleware); // Register first, so it sees errors thrown by everything after it.
 * app.use(bodyParser());
 * app.use(router.routes());
 */
export function RasputinInit(options: RasputinKoaOptions): RasputinKoa;

/** @internal Test overload; omitted from the published declaration surface. */
export function RasputinInit(options: RasputinKoaOptions, hooks: RasputinKoaHooks): RasputinKoa;

export function RasputinInit(
	options: RasputinKoaOptions,
	hooks: RasputinKoaHooks = {},
): RasputinKoa {
	const installGlobalHandlers = hooks.installGlobalHandlers ?? options.installGlobalHandlers;
	const installTransportSignalHandlers =
		hooks.installTransportSignalHandlers ?? options.installTransportSignalHandlers;

	const { client, runtime, observeExecutions } = createRasputinRuntime(options, {
		sdkName: SDK_NAME,
		sdkVersion: SDK_VERSION,
		fetch: hooks.fetch,
		installGlobalHandlers,
		installTransportSignalHandlers,
		announceDeploy: hooks.announceDeploy,
	});

	return {
		client,
		middleware: createKoaMiddleware(client, runtime, observeExecutions),
	};
}
