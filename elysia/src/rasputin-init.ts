/**
 * Elysia owns a reliable request/response lifecycle, so this integration creates HTTP execution
 * boundaries automatically around the full middleware and handler chain. Framework-specific code is
 * intentionally limited to lifecycle wiring; recording, serialization, and safety policy stay in
 * the framework-neutral Node recorder.
 */
import {
	type CaptureContext,
	createClient,
	isClientEnabled,
	type RasputinClient,
	type RasputinOptions,
} from '@rasputin-ai/core';
import {
	createExecutionRecorder,
	type ExecutionRecorderOptions,
	type ExecutionScope,
	installAutomaticExecutionRuntime,
	installGlobalHandlers,
	type RasputinExecution,
	type RasputinNodeClient,
	scheduleInstrumentationManifestUpload,
} from '@rasputin-ai/node';
import { Elysia } from 'elysia';
import type { HigherOrderFunction } from 'elysia/types';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

export type RasputinElysiaPlugin = ReturnType<typeof buildPlugin>;

export type RasputinElysia = {
	client: RasputinNodeClient;
	plugin: RasputinElysiaPlugin;
};

export type RasputinElysiaOptions = RasputinOptions & {
	/** Bounded runtime-state capture. Enabled by default; successful executions are discarded. */
	executionRecorder?: ExecutionRecorderOptions;
};

/** @internal Test seams for exercising the integration without mutating process globals. */
type RasputinElysiaHooks = {
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	/** Install process uncaught/rejection handlers. Default true. */
	installGlobalHandlers?: boolean;
};

type ElysiaRequestHandler = (request: Request) => Response | Promise<Response>;

const withExecution = (
	client: RasputinClient,
	execution: RasputinExecution,
	installRuntime: boolean,
	manifest: {
		projectApiKey: string;
		release: string;
		apiUrl?: string;
		fetch?: RasputinElysiaHooks['fetch'];
		enabled: boolean;
		sourceRoot?: string;
		sourceRoots?: Record<string, string>;
		logSuccess?: boolean;
	},
): RasputinNodeClient => {
	const uninstallRuntime = installRuntime ? installAutomaticExecutionRuntime(execution) : () => {};
	const manifestUpload = scheduleInstrumentationManifestUpload(manifest);
	return {
		...client,
		execution,
		getStats: () => ({ ...client.getStats(), recorder: execution.getStats() }),
		verifyConfiguration: manifestUpload.verify,
		captureException: (error: unknown, context?: CaptureContext) => {
			const runtimeState =
				context?.runtimeState ??
				execution.getErrorState(
					error,
					context?.request ? { kind: 'http', request: context.request } : undefined,
				);
			const result = client.captureException(error, { ...context, runtimeState });
			// Retry if init upload failed. Late imports already flush via the registry hook.
			manifestUpload.flushSoon();
			return result;
		},
		flush: async (timeoutMs?: number) => {
			await client.flush(timeoutMs);
			await manifestUpload.wait();
		},
		close: async () => {
			uninstallRuntime();
			manifestUpload.disconnect();
			await client.close();
			await manifestUpload.wait();
		},
	};
};

const toStatus = (status: number | string | undefined): number | undefined => {
	if (typeof status === 'number' && Number.isFinite(status)) return status;
	if (typeof status === 'string') {
		const parsed = Number(status);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
};

const isPromiseLike = (value: unknown): value is PromiseLike<Response> => {
	return Boolean(value) && typeof (value as PromiseLike<Response>).then === 'function';
};

const finishExecution = (
	scope: ExecutionScope,
	metadata?: Partial<Parameters<RasputinExecution['createScope']>[0]>,
) => {
	try {
		scope.finish(metadata);
	} catch {
		// Runtime capture cannot be allowed to turn a successful response into an SDK failure.
	}
};

const rememberExecutionError = (scope: ExecutionScope, error: unknown) => {
	try {
		scope.getErrorState(error);
	} catch {
		// Preserve the application's original error.
	}
};

const buildPlugin = (
	client: RasputinNodeClient,
	execution: RasputinExecution,
	recorderEnabled: boolean,
) => {
	const executionBoundary = ((handler: ElysiaRequestHandler, initialRequest: Request) => {
		const scope = execution.createScope({
			kind: 'http',
			request: { method: initialRequest.method },
		});

		return (request: Request) =>
			scope.run(() => {
				try {
					const response = handler(request);
					if (isPromiseLike(response)) {
						return Promise.resolve(response).then(
							(value) => {
								finishExecution(scope, { request: { status: value.status } });
								return value;
							},
							(error) => {
								rememberExecutionError(scope, error);
								finishExecution(scope);
								throw error;
							},
						);
					}
					finishExecution(scope, { request: { status: response.status } });
					return response;
				} catch (error) {
					rememberExecutionError(scope, error);
					finishExecution(scope);
					throw error;
				}
			});
	}) as unknown as HigherOrderFunction;

	const plugin = new Elysia({ name: 'rasputin' }).decorate('rasputin', client);
	// Elysia's higher-order request wrapper is the only lifecycle boundary that
	// surrounds parsing, handlers, and error hooks without reading the body.
	if (recorderEnabled) plugin.wrap(executionBoundary);

	return plugin.onError({ as: 'global' }, ({ error, request, set, route }) => {
		const requestContext = {
			method: request.method,
			route: route || undefined,
			status: toStatus(set.status),
		};
		try {
			const runtimeState = execution.getErrorState(error, {
				kind: 'http',
				request: requestContext,
			});
			client.captureException(error, { request: requestContext, runtimeState });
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
 *  projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *  release: process.env.RASPUTIN_RELEASE!,
 *  environment: process.env.NODE_ENV ?? 'development',
 *  enabled: ['staging', 'production'].includes(process.env.NODE_ENV ?? 'development'),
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
	try {
		const {
			installGlobalHandlers: installProcessHandlers = true,
			fetch,
			announceDeploy,
			installTransportSignalHandlers,
		} = hooks;

		const client = createClient(options, {
			fetch,
			announceDeploy,
			installTransportSignalHandlers,
			sdkVersion: SDK_VERSION,
			sdkName: SDK_NAME,
		});

		const recorderEnabled =
			isClientEnabled(options) && options.executionRecorder?.enabled !== false;

		const execution = createExecutionRecorder({
			...options.executionRecorder,
			enabled: recorderEnabled,
		});

		const wrappedClient = withExecution(client, execution, recorderEnabled, {
			projectApiKey: options.projectApiKey,
			release: options.release,
			apiUrl: options.apiUrl,
			fetch,
			enabled: isClientEnabled(options),
			sourceRoot: options.sourceRoot,
			sourceRoots: options.sourceRoots,
			logSuccess: options.logSuccess,
		});

		if (isClientEnabled(options) && installProcessHandlers) {
			installGlobalHandlers(wrappedClient);
		}

		return {
			client: wrappedClient,
			plugin: buildPlugin(wrappedClient, execution, recorderEnabled),
		};
	} catch {
		const client = createClient({ ...options, enabled: false });
		const execution = createExecutionRecorder({ enabled: false });
		const wrappedClient = withExecution(client, execution, false, {
			projectApiKey: options.projectApiKey,
			release: options.release,
			apiUrl: options.apiUrl,
			enabled: false,
			sourceRoot: options.sourceRoot,
			sourceRoots: options.sourceRoots,
			logSuccess: options.logSuccess,
		});
		return { client: wrappedClient, plugin: buildPlugin(wrappedClient, execution, false) };
	}
}
