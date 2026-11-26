/**
 * Boot the Node/Bun SDK: client + process global handlers.
 * Call once at process start. Never throws into the host app.
 *
 * @example
 * RasputinInit({
 *   dsn: process.env.RASPUTIN_DSN!,
 *   projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *   release: process.env.RASPUTIN_RELEASE!,
 *   environment: 'production',
 * });
 */
import type { TransportFetch } from '@rasputin-ai/core';
import {
	createRasputinRuntime,
	type RasputinNodeClient,
	type RasputinNodeOptions,
} from './create-rasputin-runtime';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

export type {
	RasputinNodeClient,
	RasputinNodeClientStats,
	RasputinNodeOptions,
} from './create-rasputin-runtime';

/** @internal Test seams omitted from the published declaration surface. */
type RasputinNodeHooks = {
	fetch?: TransportFetch;
};

export function RasputinInit(options: RasputinNodeOptions): RasputinNodeClient;

/** @internal Test overload; omitted from the published declaration surface. */
export function RasputinInit(
	options: RasputinNodeOptions,
	hooks: RasputinNodeHooks,
): RasputinNodeClient;

export function RasputinInit(
	options: RasputinNodeOptions,
	hooks: RasputinNodeHooks = {},
): RasputinNodeClient {
	return createRasputinRuntime(options, {
		sdkName: SDK_NAME,
		sdkVersion: SDK_VERSION,
		fetch: hooks.fetch,
		installGlobalHandlers: options.installGlobalHandlers,
		installTransportSignalHandlers: options.installTransportSignalHandlers,
	}).client;
}
