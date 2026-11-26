import type { RasputinNodeClient } from '@rasputin-ai/node';
import type { ExecutionRuntime, ExecutionRuntimeScope } from '@rasputin-ai/node/internal';
import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';

type RequestLabels = {
	method: string;
	route: string;
	status?: number;
};

type CapturedFailure = {
	error: unknown;
};

const UNMATCHED_ROUTE = '*';
const CATCH_ALL_ROUTES = new Set(['*', '/*']);
const SKIP_OVERRIDE = Symbol.for('skip-override');
const DISPLAY_NAME = Symbol.for('fastify.display-name');
const PLUGIN_META = Symbol.for('plugin-meta');

const requestScopes = new WeakMap<FastifyRequest, ExecutionRuntimeScope>();
const requestFailures = new WeakMap<FastifyRequest, CapturedFailure>();
const finishedRequests = new WeakSet<FastifyRequest>();
const requestCompleters = new WeakMap<FastifyRequest, () => void>();

const registeredRoutePattern = (url: unknown): string | undefined => {
	if (typeof url !== 'string') return undefined;
	const path = url.trim();
	if (!path) return undefined;
	if (CATCH_ALL_ROUTES.has(path)) return UNMATCHED_ROUTE;
	return path;
};

const requestRoutePattern = (request: FastifyRequest): string =>
	registeredRoutePattern(request.routeOptions?.url) ?? UNMATCHED_ROUTE;

const requestLabels = (request: FastifyRequest, reply: FastifyReply): RequestLabels => {
	const status = reply.statusCode;
	return {
		method: request.method,
		route: requestRoutePattern(request),
		...(reply.raw.headersSent && typeof status === 'number' && Number.isFinite(status)
			? { status }
			: {}),
	};
};

const captureParsedBody = (scope: ExecutionRuntimeScope, request: FastifyRequest) => {
	try {
		const body: unknown = request.body;
		if (body === undefined) return;
		scope.captureInput(body);
	} catch {
		// Optional enrichment cannot block request finalization or error reporting.
	}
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
	request: FastifyRequest,
	reply: FastifyReply,
) => {
	if (finishedRequests.has(request)) return;
	finishedRequests.add(request);
	const scope = requestScopes.get(request);
	if (!scope) return;
	try {
		captureParsedBody(scope, request);
		const labels = requestLabels(request, reply);
		mergeRequestMetadata(scope, labels);
		const captured = requestFailures.get(request);
		const observation = captured ? observeExecutionError(scope, captured.error) : undefined;
		scope.finish({ request: labels });
		if (!captured) return;
		client.captureException(captured.error, {
			request: labels,
			...(observation ? { observation } : {}),
		});
	} catch {
		// SDK must never throw into the host app.
	}
};

const continueInScope = (scope: ExecutionRuntimeScope | undefined, hookDone: () => void) => {
	if (!scope) {
		hookDone();
		return;
	}
	scope.run(() => hookDone());
};

export const createFastifyPlugin = (
	client: RasputinNodeClient,
	runtime: ExecutionRuntime,
	wrapRequests: boolean,
): FastifyPluginCallback => {
	const plugin: FastifyPluginCallback = (fastify, _opts, done) => {
		if (!wrapRequests) {
			done();
			return;
		}

		fastify.addHook('onRequest', (request, reply, hookDone) => {
			let scope: ExecutionRuntimeScope | undefined;
			try {
				scope = runtime.createScope({
					kind: 'http',
					request: { method: request.method },
				});

                requestScopes.set(request, scope);

                mergeRequestMetadata(scope, {
					method: request.method,
					route: requestRoutePattern(request),
				});

                const complete = () => completeScope(client, request, reply);
				requestCompleters.set(request, complete);

                reply.raw.once('finish', complete);
				reply.raw.once('close', complete);
			} catch {
				hookDone();
				return;
			}
			continueInScope(scope, hookDone);
		});

		fastify.addHook('preHandler', (request, _reply, hookDone) => {
			continueInScope(requestScopes.get(request), hookDone);
		});

		fastify.addHook('onError', (request, reply, error, hookDone) => {
			try {
				if (finishedRequests.has(request)) {
					const scope = requestScopes.get(request);
					const observation = scope ? observeExecutionError(scope, error) : undefined;
					client.captureException(error, {
						request: requestLabels(request, reply),
						...(observation ? { observation } : {}),
					});
				} else {
					requestFailures.set(request, { error });
				}
			} catch {
				// SDK must never throw into the host app.
			}
			hookDone();
		});

		fastify.addHook('onResponse', (request, _reply, hookDone) => {
			try {
				requestCompleters.get(request)?.();
			} catch {
				// SDK must never throw into the host app.
			}
			hookDone();
		});

		fastify.addHook('onRequestAbort', (request, hookDone) => {
			try {
				requestCompleters.get(request)?.();
			} catch {
				// SDK must never throw into the host app.
			}
			hookDone();
		});

		done();
	};

	return Object.assign(plugin, {
		[SKIP_OVERRIDE]: true,
		[DISPLAY_NAME]: 'rasputin',
		[PLUGIN_META]: { name: 'rasputin', fastify: '>=5.12.8 <6' },
	});
};
