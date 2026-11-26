import type { RasputinNodeClient } from '@rasputin-ai/node';
import type { ExecutionRuntime, ExecutionRuntimeScope } from '@rasputin-ai/node/internal';
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';

type RequestLabels = {
	method: string;
	route: string;
	status?: number;
};

type CapturedFailure = {
	error: unknown;
};

const requestScopes = new WeakMap<Request, ExecutionRuntimeScope>();
const requestFailures = new WeakMap<Request, CapturedFailure>();
const finishedRequests = new WeakSet<Request>();
const requestPatterns = new WeakMap<Request, string>();
const watchedRequests = new WeakSet<Request>();

const registeredRoutePattern = (path: unknown): string | undefined => {
	if (typeof path === 'string' && path.length > 0) return path;
	if (
		Array.isArray(path) &&
		path.length === 1 &&
		typeof path[0] === 'string' &&
		path[0].length > 0
	) {
		return path[0];
	}
	return undefined;
};

const rememberRoutePattern = (req: Request, path: unknown) => {
	const pattern = registeredRoutePattern(path) ?? '*';
	requestPatterns.set(req, pattern);
	return pattern;
};

const watchRoutePattern = (req: Request, onPattern: (pattern: string) => void) => {
	if (watchedRequests.has(req)) return;
	watchedRequests.add(req);
	let route = req.route;
	Object.defineProperty(req, 'route', {
		configurable: true,
		enumerable: true,
		get: () => route,
		set(value: Request['route']) {
			route = value;
			onPattern(rememberRoutePattern(req, value?.path));
		},
	});
};

const requestRoutePattern = (req: Request): string => requestPatterns.get(req) ?? '*';

const requestLabels = (req: Request, res: Response): RequestLabels => {
	const status = res.statusCode;
	return {
		method: req.method,
		route: requestRoutePattern(req),
		...(res.headersSent && typeof status === 'number' && Number.isFinite(status) ? { status } : {}),
	};
};

const captureParsedBody = (scope: ExecutionRuntimeScope, req: Request) => {
	const body: unknown = req.body;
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

export const createExpressMiddleware = (
	client: RasputinNodeClient,
	runtime: ExecutionRuntime,
	wrapRequests: boolean,
): { requestMiddleware: RequestHandler; errorMiddleware: ErrorRequestHandler } => {
	const requestMiddleware: RequestHandler = (req, res, next) => {
		if (!wrapRequests) {
			return next();
		}

		const scope = runtime.createScope({
			kind: 'http',
			request: { method: req.method },
		});
		requestScopes.set(req, scope);
		watchRoutePattern(req, (route) => {
			mergeRequestMetadata(scope, { method: req.method, route });
		});

		const complete = () => {
			if (finishedRequests.has(req)) return;
			finishedRequests.add(req);
			res.off('finish', complete);
			res.off('close', complete);
			try {
				captureParsedBody(scope, req);
				const request = requestLabels(req, res);
				mergeRequestMetadata(scope, request);
				const captured = requestFailures.get(req);
				const observation = captured ? observeExecutionError(scope, captured.error) : undefined;
				scope.finish({ request });
				if (!captured) return;
				client.captureException(captured.error, {
					request,
					...(observation ? { observation } : {}),
				});
			} catch {
				// SDK must never throw into the host app.
			}
		};

		// req 'close' also fires when the body has been read, before the handler
		// finishes. Wait for the response so JSON POSTs keep their recording.
		res.once('finish', complete);
		res.once('close', complete);
		return scope.run(() => next());
	};

	const errorMiddleware: ErrorRequestHandler = (error, req, res, next) => {
		try {
			const scope = requestScopes.get(req);
			if (finishedRequests.has(req)) {
				const observation = scope ? observeExecutionError(scope, error) : undefined;
				client.captureException(error, {
					request: requestLabels(req, res),
					...(observation ? { observation } : {}),
				});
			} else if (scope) {
				// Observe at response completion so the final status decides adaptive activation.
				requestFailures.set(req, { error });
			} else {
				client.captureException(error, { request: requestLabels(req, res) });
			}
		} catch {
			// SDK must never throw into the host app.
		}
		return next(error);
	};

	return { requestMiddleware, errorMiddleware };
};
