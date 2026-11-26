/**
 * Elysia owns a reliable request/response lifecycle, so this integration creates HTTP execution
 * boundaries automatically around the full middleware and handler chain. Framework-specific code is
 * intentionally limited to lifecycle wiring; recording, serialization, and safety policy stay in
 * the framework-neutral Node recorder.
 */
import type { RasputinExecution, RasputinNodeClient, RasputinNodeOptions } from '@rasputin-ai/node';
import {
	createRasputinRuntime,
	type ExecutionRuntime,
	type ExecutionRuntimeScope,
} from '@rasputin-ai/node/internal';
import { Elysia } from 'elysia';
import type { HigherOrderFunction } from 'elysia/types';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

/** Elysia plugin returned by `RasputinInit`. Register it with `.use(plugin)`. */
export type RasputinElysiaPlugin = ReturnType<typeof buildPlugin>;

export type RasputinElysia = {
	/** Use this for `captureException`, `flush`, and wrapping background jobs. */
	client: RasputinNodeClient;
	/** Register early with `.use(plugin)` so each HTTP request is recorded. */
	plugin: RasputinElysiaPlugin;
};

export type RasputinElysiaOptions = RasputinNodeOptions;

/** @internal Test seams for exercising the integration without mutating process globals. */
type RasputinElysiaHooks = {
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	/** Install process uncaught/rejection handlers. Default true. */
	installGlobalHandlers?: boolean;
};

type ElysiaRequestHandler = (request: Request) => Response | Promise<Response>;

const CONTEXT_BODY = 'body';

const requestScopes = new WeakMap<Request, ExecutionRuntimeScope>();

const toStatus = (status: number | string | undefined): number | undefined => {
	if (typeof status === 'number' && Number.isFinite(status)) return status;
	if (typeof status === 'string') {
		const parsed = Number(status);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
};

const isNativeResponsePromise = (value: unknown): value is Promise<Response> => {
	try {
		return Object.prototype.toString.call(value) === '[object Promise]';
	} catch {
		return false;
	}
};

const finishExecution = (
	scope: ExecutionRuntimeScope,
	metadata?: Partial<Parameters<RasputinExecution['createScope']>[0]>,
) => {
	try {
		scope.finish(metadata);
	} catch {
		// Runtime capture cannot be allowed to turn a successful response into an SDK failure.
	}
};

const observeExecutionError = (scope: ExecutionRuntimeScope, error: unknown) => {
	try {
		return scope.observeError(error);
	} catch {
		return undefined;
	}
};

const mergeRequestMetadata = (
	scope: ExecutionRuntimeScope | undefined,
	request: { method?: string; route?: string; status?: number },
) => {
	if (!scope) return;
	try {
		scope.mergeMetadata({ request });
	} catch {
		// Label completion cannot affect the host request.
	}
};

const captureParsedRequestBody = (scope: ExecutionRuntimeScope | undefined, parsed: unknown) => {
	if (!scope || parsed === undefined) return;
	try {
		scope.captureInput(parsed);
	} catch {
		// Input capture cannot affect the host request.
	}
};

const buildPlugin = (
	client: RasputinNodeClient,
	runtime: ExecutionRuntime,
	wrapRequests: boolean,
) => {
	const executionBoundary = ((handler: ElysiaRequestHandler, initialRequest: Request) => {
		return (request: Request) => {
			const scope = runtime.createScope({
				kind: 'http',
				request: { method: request.method || initialRequest.method },
			});

			try {
				requestScopes.set(request, scope);
				requestScopes.set(initialRequest, scope);
			} catch {
				// Scope lookup is best-effort; capture without it stays exception-only.
			}

			return scope.run(() => {
				const response = handler(request);
				if (isNativeResponsePromise(response)) {
					Promise.prototype.then.call(
						response,
						(value: Response) => {
							finishExecution(scope, { request: { status: value.status } });
						},
						(_error: unknown) => {
							// onError merges status, observes, and finishes.
						},
					);
					return response;
				}
				finishExecution(scope, { request: { status: response.status } });
				return response;
			});
		};
	}) as unknown as HigherOrderFunction;

	const plugin = new Elysia({ name: 'rasputin' }).decorate('rasputin', client);
	// Elysia's higher-order request wrapper is the only lifecycle boundary that
	// surrounds parsing, handlers, and error hooks without reading the body.
	if (wrapRequests) plugin.wrap(executionBoundary);

	return plugin
		.onTransform({ as: 'global' }, (context: { request: Request } & Record<string, unknown>) => {
			const request = context.request;
			const scope = requestScopes.get(request);
			// After parse and before validation, so a 422 still has the parsed body.
			// Computed key so sucrose does not infer a body on routes that call request.json().
			const parsed = context[CONTEXT_BODY];
			captureParsedRequestBody(scope, parsed);
		})
		.onBeforeHandle({ as: 'global' }, ({ request, route }) => {
			mergeRequestMetadata(requestScopes.get(request), {
				method: request.method,
				route: route || undefined,
			});
		})
		.onError({ as: 'global' }, ({ error, request, set, route }) => {
			const requestContext = {
				method: request.method,
				route: route || undefined,
				status: toStatus(set.status),
			};
			try {
				const scope = requestScopes.get(request);
				mergeRequestMetadata(scope, requestContext);
				const observation = scope ? observeExecutionError(scope, error) : undefined;
				if (scope) finishExecution(scope, { request: requestContext });
				client.captureException(error, {
					request: requestContext,
					...(observation ? { observation } : {}),
				});
			} catch {
				// SDK must never throw into the host app.
			}
			// Never return a value — let the host's onError produce the HTTP response.
			return;
		});
};

/**
 * Boot Rasputin for Elysia: process handlers + request `onError` plugin.
 *
 * @example
 * const { client, plugin } = RasputinInit({
 *  dsn: process.env.RASPUTIN_DSN!,
 *  projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *  release: process.env.RASPUTIN_RELEASE!,
 *  environment: 'production',
 * });
 * app.use(plugin); // Chain this plugin as early as possible with .use(), before any other plugins or middleware.
 * client.captureException(err); // manual capture
 * await client.flush();         // serverless shutdown
 *
 * Never throws into the host app.
 */
export function RasputinInit(options: RasputinElysiaOptions): RasputinElysia;

/** @internal Test overload; omitted from the published declaration surface. */
export function RasputinInit(
	options: RasputinElysiaOptions,
	hooks: RasputinElysiaHooks,
): RasputinElysia;

export function RasputinInit(
	options: RasputinElysiaOptions,
	hooks: RasputinElysiaHooks = {},
): RasputinElysia {
	const {
		installGlobalHandlers: installProcessHandlers = options.installGlobalHandlers,
		fetch,
		announceDeploy,
		installTransportSignalHandlers = options.installTransportSignalHandlers,
	} = hooks;

	const { client, runtime, observeExecutions, startStartupWork } = createRasputinRuntime(options, {
		sdkName: SDK_NAME,
		sdkVersion: SDK_VERSION,
		fetch,
		installGlobalHandlers: installProcessHandlers,
		installTransportSignalHandlers,
		announceDeploy,
		deferStartupWork: true,
	});

	// Announce and manifest upload wait for listen so a self-hosted API can reach its own /deploy.
	const plugin = buildPlugin(client, runtime, observeExecutions).onStart(() => {
		startStartupWork();
	});

	return { client, plugin };
}
