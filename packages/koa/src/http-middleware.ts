import type { RasputinNodeClient } from '@rasputin-ai/node';
import type { ExecutionRuntime, ExecutionRuntimeScope } from '@rasputin-ai/node/internal';
import type { Context, Middleware } from 'koa';

type RequestLabels = {
	method: string;
	route: string;
	status?: number;
};

type Failure = {
	error: unknown;
	/** True when the error escaped the middleware chain, so Koa has not chosen a status yet. */
	escaped: boolean;
};

type RequestState = {
	/** An error a downstream handler swallowed and re-emitted on `app`, not yet reported. */
	emitted?: Failure;
	/** The error reported by the middleware, so Koa's own `error` event does not report it twice. */
	reported?: Failure;
	finished: boolean;
};

const UNMATCHED_ROUTE = '*';
const DEFAULT_ERROR_STATUS = 500;

const ROUTE_PROPERTY = '_matchedRoute';

const requestStates = new WeakMap<Context, RequestState>();
const watchedApps = new WeakSet<object>();

const routeLabel = (matched: unknown): string => {
	if (typeof matched !== 'string' || matched.length === 0) return UNMATCHED_ROUTE;

	return matched;
};

// Koa has no router of its own. @koa/router and koa-router both record the pattern of the route
// they dispatched on `ctx._matchedRoute`.
const dispatchedRoutePattern = (ctx: Context): string =>
	routeLabel(Reflect.get(ctx, ROUTE_PROPERTY));

// The router runs inside next(), so the route is only known once a handler is about to run.
// Watching the assignment lets the scope know its route in time for route-scoped recording.
const watchRoutePattern = (ctx: Context, onRoute: (route: string) => void) => {
	let matched: unknown = Reflect.get(ctx, ROUTE_PROPERTY);

	Object.defineProperty(ctx, ROUTE_PROPERTY, {
		configurable: true,
		enumerable: true,
		get: () => matched,
		set(value: unknown) {
			matched = value;
			onRoute(routeLabel(value));
		},
	});
};

const isHttpStatus = (value: unknown): value is number =>
	typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;

// Mirrors how Koa picks the status for a thrown error, which only happens after our middleware
// has already seen it.
const statusForThrownError = (error: unknown): number => {
	if (typeof error !== 'object' || error === null) return DEFAULT_ERROR_STATUS;

	const status: unknown = Reflect.get(error, 'status') ?? Reflect.get(error, 'statusCode');
	if (isHttpStatus(status)) return status;

	if (Reflect.get(error, 'code') === 'ENOENT') return 404;

	return DEFAULT_ERROR_STATUS;
};

const requestLabels = (ctx: Context, failure: Failure | undefined): RequestLabels => {
	const labels: RequestLabels = {
		method: ctx.method,
		route: dispatchedRoutePattern(ctx),
	};

	if (failure?.escaped) {
		labels.status = statusForThrownError(failure.error);
		return labels;
	}

	if (isHttpStatus(ctx.status)) labels.status = ctx.status;

	return labels;
};

const captureParsedBody = (scope: ExecutionRuntimeScope, ctx: Context) => {
	const body: unknown = Reflect.get(ctx.request, 'body');
	if (body === undefined) return;

	scope.captureInput(body);
};

const observeExecutionError = (scope: ExecutionRuntimeScope, error: unknown) => {
	try {
		return scope.observeError(error);
	} catch {
		return undefined;
	}
};

const mergeRequestMetadata = (scope: ExecutionRuntimeScope, request: RequestLabels) => {
	try {
		scope.mergeMetadata({ request });
	} catch {
		// Label completion cannot affect the host request.
	}
};

const completeScope = (
	client: RasputinNodeClient,
	scope: ExecutionRuntimeScope,
	ctx: Context,
	failure: Failure | undefined,
) => {
	try {
		captureParsedBody(scope, ctx);

		const request = requestLabels(ctx, failure);
		mergeRequestMetadata(scope, request);

		if (!failure) {
			scope.finish({ request });
			return;
		}

		const observation = observeExecutionError(scope, failure.error);
		scope.finish({ request });

		client.captureException(failure.error, { request, observation });
	} catch {
		// SDK must never throw into the host app.
	}
};

// Koa re-emits an escaped error itself, wrapping non-Error values in a new Error first, so an
// escaped failure covers whatever Koa emits for the same request afterwards.
const isAlreadyReported = (state: RequestState, error: unknown): boolean => {
	if (!state.reported) return false;
	if (state.reported.escaped) return true;

	return Object.is(state.reported.error, error);
};

// Koa emits `error` on the app for errors that never reach our middleware: ones a downstream
// handler swallowed and re-emitted, and ones raised after the response started, like stream
// failures. Koa only installs its default logger when no listener exists, and it does so before
// the first request, so adding ours here does not silence it.
const reportAppError = (client: RasputinNodeClient, error: unknown, ctx: Context | undefined) => {
	try {
		const state = ctx ? requestStates.get(ctx) : undefined;
		if (!ctx || !state) return;

		if (isAlreadyReported(state, error)) return;

		if (!state.finished) {
			state.emitted ??= { error, escaped: false };
			return;
		}

		state.reported = { error, escaped: false };
		client.captureException(error, { request: requestLabels(ctx, state.reported) });
	} catch {
		// SDK must never throw into the host app.
	}
};

const watchAppErrors = (client: RasputinNodeClient, ctx: Context) => {
	if (watchedApps.has(ctx.app)) return;

	watchedApps.add(ctx.app);
	ctx.app.on('error', (error: unknown, errorCtx?: Context) => {
		reportAppError(client, error, errorCtx);
	});
};

// Without request recording there is no scope, but thrown errors are still reported.
const captureWithoutScope = (client: RasputinNodeClient, ctx: Context, error: unknown) => {
	try {
		const request = requestLabels(ctx, { error, escaped: true });
		client.captureException(error, { request });
	} catch {
		// SDK must never throw into the host app.
	}
};

export const createKoaMiddleware = (
	client: RasputinNodeClient,
	runtime: ExecutionRuntime,
	wrapRequests: boolean,
): Middleware => {
	if (!wrapRequests) {
		return async (ctx, next) => {
			try {
				await next();
			} catch (error) {
				captureWithoutScope(client, ctx, error);
				throw error;
			}
		};
	}

	return async (ctx, next) => {
		const scope = runtime.createScope({
			kind: 'http',
			request: { method: ctx.method },
		});
		const state: RequestState = { finished: false };
		requestStates.set(ctx, state);
		watchAppErrors(client, ctx);
		watchRoutePattern(ctx, (route) => {
			mergeRequestMetadata(scope, { method: ctx.method, route });
		});

		let failure: Failure | undefined;
		try {
			await scope.run(async () => {
				await next();
			});
			failure = state.emitted;
		} catch (error) {
			failure = { error, escaped: true };
			throw error;
		} finally {
			state.reported = failure;
			state.finished = true;
			completeScope(client, scope, ctx, failure);
		}
	};
};
