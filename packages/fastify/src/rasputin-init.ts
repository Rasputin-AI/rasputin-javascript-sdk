/**
 * Fastify owns a reliable plugin lifecycle, so this integration records the full parser and
 * handler chain without reading the body or replacing the app's response.
 */
import type { RasputinNodeClient, RasputinNodeOptions } from '@rasputin-ai/node';
import { createRasputinRuntime } from '@rasputin-ai/node/internal';
import type { FastifyPluginCallback } from 'fastify';
import { createFastifyPlugin } from './http-plugin';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

export type RasputinFastifyOptions = RasputinNodeOptions;

export type RasputinFastify = {
	/** Use this for `captureException`, `flush`, and wrapping background jobs. */
	client: RasputinNodeClient;
	/** Register with `await app.register(plugin)` before routes and route plugins. */
	plugin: FastifyPluginCallback;
};

/** @internal Test seams omitted from the published declaration surface. */
type RasputinFastifyHooks = {
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	installGlobalHandlers?: boolean;
};

/**
 * Boot Rasputin for Fastify 5.12.8+: process handlers plus one request plugin.
 *
 * Never throws into the host app.
 *
 * @example
 * const { client, plugin } = RasputinInit({
 *   dsn: process.env.RASPUTIN_DSN!,
 *   projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *   release: process.env.RASPUTIN_RELEASE!,
 *   environment: 'production',
 * });
 *
 * await app.register(plugin); // Register before routes and route plugins.
 * app.get('/health', async () => 'ok');
 */
export function RasputinInit(options: RasputinFastifyOptions): RasputinFastify;

/** @internal Test overload; omitted from the published declaration surface. */
export function RasputinInit(
	options: RasputinFastifyOptions,
	hooks: RasputinFastifyHooks,
): RasputinFastify;

export function RasputinInit(
	options: RasputinFastifyOptions,
	hooks: RasputinFastifyHooks = {},
): RasputinFastify {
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
		plugin: createFastifyPlugin(client, runtime, observeExecutions),
	};
}
