import { type RasputinBrowserClient, RasputinInit } from '@rasputin-ai/browser';
import { type ClientInit, type HandleClientError, isHttpError } from '@sveltejs/kit';
import type { RasputinSvelteKitClientOptions } from './options';

const shouldCaptureClientError = (error: unknown): boolean => {
	if (isHttpError(error)) return false;
	return error instanceof Error || typeof error === 'string';
};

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
					// Event-handler throws never reach Kit handleError.
					installGlobalHandlers: clientOptions.installGlobalHandlers ?? true,
				});
			} catch {
				client = undefined;
			}
			return userInit?.();
		},
		handleError: (input) => {
			try {
				// Kit serializes server failures as POJOs. Recapturing them is [object Object].
				if (shouldCaptureClientError(input.error)) {
					client?.captureException(input.error);
				}
			} catch {
				// SDK must never throw into the host app.
			}
			if (userHandleError) return userHandleError(input);
			return { message: input.message };
		},
	};
}
