/**
 * Hono owns a reliable middleware lifecycle, so this integration records the full handler
 * chain without reading the body or replacing the app's response.
 */
import type { RasputinNodeClient, RasputinNodeOptions } from '@rasputin-ai/node';
import { createRasputinRuntime } from '@rasputin-ai/node/internal';
import type { MiddlewareHandler } from 'hono';
import { createHonoMiddleware } from './http-middleware';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

export type RasputinHonoOptions = RasputinNodeOptions;

export type RasputinHono = {
	/** Use this for `captureException`, `flush`, and wrapping background jobs. */
	client: RasputinNodeClient;
	/** Register with `app.use(middleware)` before other middleware and routes. */
	middleware: MiddlewareHandler;
};

/** @internal Test seams omitted from the published declaration surface. */
type RasputinHonoHooks = {
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	installGlobalHandlers?: boolean;
};

/**
 * Boot Rasputin for Hono 4.8+: process handlers plus one request middleware.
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
 * app.use(middleware); // Register before other middleware and routes.
 * app.get('/health', (c) => c.text('ok'));
 */
export function RasputinInit(options: RasputinHonoOptions): RasputinHono;

/** @internal Test overload; omitted from the published declaration surface. */
export function RasputinInit(options: RasputinHonoOptions, hooks: RasputinHonoHooks): RasputinHono;

export function RasputinInit(
	options: RasputinHonoOptions,
	hooks: RasputinHonoHooks = {},
): RasputinHono {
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
		middleware: createHonoMiddleware(client, runtime, observeExecutions),
	};
}
