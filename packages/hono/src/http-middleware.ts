import type { RasputinNodeClient } from '@rasputin-ai/node';
import type { ExecutionRuntime, ExecutionRuntimeScope } from '@rasputin-ai/node/internal';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes, routePath } from 'hono/route';

type RequestLabels = {
	method: string;
	route: string;
	status?: number;
};

const UNMATCHED_ROUTE = '*';
const CATCH_ALL_ROUTES = new Set(['*', '/*']);

const registeredPath = (value: string | undefined): string | undefined => {
	const path = value?.trim();
	return path ? path : undefined;
};

const routeLabel = (path: string | undefined): string | undefined => {
	const registered = registeredPath(path);
	if (!registered) return undefined;
	if (CATCH_ALL_ROUTES.has(registered)) return UNMATCHED_ROUTE;
	return registered;
};

const dispatchedRoutePattern = (c: Context): string => {
	try {
		return routeLabel(routePath(c)) ?? UNMATCHED_ROUTE;
	} catch {
		return UNMATCHED_ROUTE;
	}
};

const unambiguousMatchedRoute = (c: Context): string | undefined => {
	try {
		const currentIndex = c.req.routeIndex;
		const paths = new Set<string>();
		const routes = matchedRoutes(c);
		for (let i = 0; i < routes.length; i++) {
			if (i === currentIndex) continue;
			const label = routeLabel(routes[i]?.path);
			if (!label) continue;
			paths.add(label);
		}
		return paths.size === 1 ? paths.values().next().value : undefined;
	} catch {
		return undefined;
	}
};

const requestLabels = (c: Context): RequestLabels => {
	const labels: RequestLabels = {
		method: c.req.method,
		route: dispatchedRoutePattern(c),
	};
	if (c.finalized) {
		const status = c.res.status;
		if (typeof status === 'number' && Number.isFinite(status)) labels.status = status;
	}
	return labels;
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
	c: Context,
	escaped: unknown,
) => {
	try {
		const request = requestLabels(c);
		mergeRequestMetadata(scope, request);
		const error = c.error ?? escaped;
		const observation = error !== undefined ? observeExecutionError(scope, error) : undefined;
		scope.finish({ request });
		if (error === undefined) return;
		client.captureException(error, {
			request,
			...(observation ? { observation } : {}),
		});
	} catch {
		// SDK must never throw into the host app.
	}
};

export const createHonoMiddleware = (
	client: RasputinNodeClient,
	runtime: ExecutionRuntime,
	wrapRequests: boolean,
): MiddlewareHandler => {
	if (!wrapRequests) {
		return async (_c, next) => {
			await next();
		};
	}

	return async (c, next) => {
		const scope = runtime.createScope({
			kind: 'http',
			request: { method: c.req.method },
		});
		const earlyRoute = unambiguousMatchedRoute(c);
		if (earlyRoute) {
			mergeRequestMetadata(scope, {
				method: c.req.method,
				route: earlyRoute,
			});
		}

		let escaped: unknown;
		try {
			await scope.run(async () => {
				await next();
			});
		} catch (error) {
			escaped = error;
			throw error;
		} finally {
			completeScope(client, scope, c, escaped);
		}
	};
};
