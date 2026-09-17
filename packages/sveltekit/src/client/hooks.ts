import { type RasputinBrowserClient, RasputinInit } from '@rasputin-ai/browser';
import type { ClientInit, HandleClientError } from '@sveltejs/kit';
import type { RasputinSvelteKitClientOptions } from './options';

export type RasputinSvelteKitClientHooks = {
	init: ClientInit;
	handleError: HandleClientError;
};

export type RasputinSvelteKitClientHooksOptions = RasputinSvelteKitClientOptions & {
	init?: ClientInit;
	handleError?: HandleClientError;
};

/** @internal Test seam omitted from the published declaration surface. */
export type RasputinSvelteKitClientHooksInternals = {
	createClient?: (options: RasputinSvelteKitClientOptions) => RasputinBrowserClient;
};

export function rasputinClientHooks(
	options: RasputinSvelteKitClientHooksOptions,
): RasputinSvelteKitClientHooks;

/** @internal */
export function rasputinClientHooks(
	options: RasputinSvelteKitClientHooksOptions,
	internals: RasputinSvelteKitClientHooksInternals,
): RasputinSvelteKitClientHooks;

export function rasputinClientHooks(
	options: RasputinSvelteKitClientHooksOptions,
	internals: RasputinSvelteKitClientHooksInternals = {},
): RasputinSvelteKitClientHooks {
	const { init: userInit, handleError: userHandleError, ...clientOptions } = options;
	let client: RasputinBrowserClient | undefined;
	const createClient = internals.createClient ?? RasputinInit;

	return {
		init: () => {
			try {
				client = createClient({
					...clientOptions,
					installGlobalHandlers: clientOptions.installGlobalHandlers ?? false,
				});
			} catch {
				client = undefined;
			}
			return userInit?.();
		},
		handleError: (input) => {
			try {
				client?.captureException(input.error);
			} catch {
				// SDK must never throw into the host app.
			}
			if (userHandleError) return userHandleError(input);
			return { message: input.message };
		},
	};
}
