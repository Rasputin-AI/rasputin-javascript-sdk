/**
 * Express owns request/error middleware, so this integration records the full parser and
 * handler chain without reading the body or replacing the app's response.
 */
import type { RasputinNodeClient, RasputinNodeOptions } from '@rasputin-ai/node';
import { createRasputinRuntime } from '@rasputin-ai/node/internal';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { createExpressMiddleware } from './http-middleware';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

export type RasputinExpressOptions = RasputinNodeOptions;

export type RasputinExpress = {
	/** Use this for `captureException`, `flush`, and wrapping background jobs. */
	client: RasputinNodeClient;
	/** Register with `app.use(requestMiddleware)` before parsers and routes. */
	requestMiddleware: RequestHandler;
	/** Register with `app.use(errorMiddleware)` after routes and before your final error handler. */
	errorMiddleware: ErrorRequestHandler;
};

/** @internal Test seams omitted from the published declaration surface. */
type RasputinExpressHooks = {
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	installGlobalHandlers?: boolean;
};

/**
 * Boot Rasputin for Express 5: process handlers plus request and error middleware.
 *
 * Never throws into the host app.
 *
 * @example
 * const { client, requestMiddleware, errorMiddleware } = RasputinInit({
 *   dsn: process.env.RASPUTIN_DSN!,
 *   projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *   release: process.env.RASPUTIN_RELEASE!,
 *   environment: 'production',
 * });
 *
 * app.use(requestMiddleware); // Register before parsers and routes.
 * app.use(express.json());
 * app.get('/health', (_req, res) => { res.send('ok'); });
 * app.use(errorMiddleware); // Register before your final error handler.
 */
export function RasputinInit(options: RasputinExpressOptions): RasputinExpress;

/** @internal Test overload; omitted from the published declaration surface. */
export function RasputinInit(
	options: RasputinExpressOptions,
	hooks: RasputinExpressHooks,
): RasputinExpress;

export function RasputinInit(
	options: RasputinExpressOptions,
	hooks: RasputinExpressHooks = {},
): RasputinExpress {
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

	const { requestMiddleware, errorMiddleware } = createExpressMiddleware(
		client,
		runtime,
		observeExecutions,
	);

	return { client, requestMiddleware, errorMiddleware };
}
