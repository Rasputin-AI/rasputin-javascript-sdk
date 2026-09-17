import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit';
import type { ServerRuntime, ServerRuntimeScope } from '../shared/server-runtime';
import { isExpectedFrameworkError } from './expected-error';
import { rememberRequestScope, requestScopeFor } from './request-scopes';

export type RasputinSvelteKitServerHooks = {
	init: ServerInit;
	handle: Handle;
	handleError: HandleServerError;
};

export type RasputinSvelteKitServerHooksOptions = {
	server: ServerRuntime;
	/**
	 * SvelteKit `$app/environment`.building. True during build and prerender.
	 * An omitted or non-boolean value fails closed instead of starting capture.
	 */
	building?: boolean;
	/** Overrides `building`. When false, the runtime stays inert. */
	capture?: boolean;
	init?: ServerInit;
	handle?: Handle;
	handleError?: HandleServerError;
};

const inertScope = (): ServerRuntimeScope => ({
	run: (callback) => callback(),
	associateError: () => {},
	finish: () => {},
});

const finishScope = (scope: ServerRuntimeScope, status?: number) => {
	try {
		scope.finish(status === undefined ? undefined : { status });
	} catch {
		// Runtime capture cannot turn a successful response into an SDK failure.
	}
};

const rememberUnexpected = (scope: ServerRuntimeScope, error: unknown) => {
	if (isExpectedFrameworkError(error)) return;
	try {
		scope.associateError(error);
	} catch {
		// Preserve the application's original error.
	}
};

const shouldCapture = (options: RasputinSvelteKitServerHooksOptions): boolean => {
	if (options.capture !== undefined) return options.capture;
	if (options.building === true) return false;
	if (options.building === false) return true;
	return false;
};

export const rasputinServerHooks = (
	options: RasputinSvelteKitServerHooksOptions,
): RasputinSvelteKitServerHooks => {
	const startRuntime = () => {
		try {
			options.server.start({ capture: shouldCapture(options) });
		} catch {
			// Initialization failures stay inert.
		}
	};
	startRuntime();

	return {
		init: () => {
			startRuntime();
			return options.init?.();
		},
		handle: ({ event, resolve }) => {
			let scope: ServerRuntimeScope;
			try {
				scope = options.server.createRequestScope({
					method: event.request.method,
					...(event.route.id ? { route: event.route.id } : {}),
				});
				rememberRequestScope(event, scope);
			} catch {
				scope = inertScope();
			}

			return scope.run(async () => {
				try {
					const result = await (options.handle
						? options.handle({ event, resolve })
						: resolve(event));
					finishScope(scope, result.status);
					return result;
				} catch (error) {
					rememberUnexpected(scope, error);
					finishScope(scope);
					throw error;
				}
			});
		},
		handleError: (input) => {
			try {
				if (!isExpectedFrameworkError(input.error)) {
					const scope = requestScopeFor(input.event);
					if (scope) {
						try {
							scope.associateError(input.error);
						} catch {
							// Binding must not fail the error hook.
						}
					}
					options.server.captureException(input.error, {
						request: {
							method: input.event.request.method,
							...(input.event.route.id ? { route: input.event.route.id } : {}),
							status: input.status,
						},
					});
				}
			} catch {
				// SDK must never throw into the host app.
			}
			if (options.handleError) return options.handleError(input);
			return { message: input.message };
		},
	};
};
