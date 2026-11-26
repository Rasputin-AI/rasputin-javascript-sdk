/**
 * Elysia owns a reliable request/response lifecycle, so this integration creates HTTP execution
 * boundaries automatically around the full middleware and handler chain. Framework-specific code is
 * intentionally limited to lifecycle wiring; recording, serialization, and safety policy stay in
 * the framework-neutral Node recorder.
 */
import {
	type CaptureContext,
	copyRedactKeys,
	createClient,
	isClientEnabled,
	parseDsn,
	type RasputinClient,
	type RasputinOptions,
	resolveClientActivation,
	resolveEndpointUrls,
	scheduleAnnounceDeploy,
} from '@rasputin-ai/core';
import type {
	ExecutionRecorderOptions,
	RasputinExecution,
	RasputinNodeClient,
} from '@rasputin-ai/node';
import {
	type AdaptiveRecordingPolicy,
	bindAdaptiveRecorder,
	bindExecutionMetrics,
	bindFunctionMetrics,
	createDynamicDurationSampleBuckets,
	createExecutionRecorder,
	type ExecutionMetricsBindings,
	type ExecutionRuntime,
	type ExecutionRuntimeScope,
	type FunctionMetricsBindings,
	installAutomaticExecutionRuntime,
	installGlobalHandlers,
	releaseExecutionMetricsBindings,
	releaseFunctionMetricsBindings,
	scheduleInstrumentationManifestUpload,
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

export type RasputinElysiaOptions = RasputinOptions & {
	/**
	 * Limits and redaction for the runtime recorder. Recording is on unless you
	 * set `enabled: false`. Successful requests and jobs are not kept.
	 */
	executionRecorder?: ExecutionRecorderOptions;
	/**
	 * Observe `uncaughtException` / nonfatal `unhandledRejection`. Default true.
	 * Rasputin does not become the host crash/recovery owner: it exits only when
	 * it is the sole `uncaughtException` listener. Set false when the host owns
	 * process diagnostics.
	 */
	installGlobalHandlers?: boolean;
	/**
	 * Install SIGINT / SIGTERM / beforeExit flush hooks. Default true.
	 * Set false when the host owns process shutdown.
	 */
	installTransportSignalHandlers?: boolean;
	/**
	 * Measure durations on a progressive schedule shared by function metrics,
	 * execution metrics, and lightweight execution recording. Default false
	 * times every eligible call and execution. True counts every call,
	 * execution, and failure, and times a subset. Function durations are
	 * keyed by function, direct caller, and execution type. Execution
	 * durations use a separate counter per execution type so they cannot
	 * move function sampling. Counters reset hourly. After 5,000 samples
	 * the tail rate still samples. Selected sessions, activations, and full
	 * capture still record every duration; metric duration statistics follow
	 * this schedule so incident traffic does not bias aggregates. Invalid
	 * values are treated as false.
	 */
	dynamicDurationSampling?: boolean;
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

const publicExecution = (runtime: ExecutionRuntime): RasputinExecution => ({
	createScope: (metadata) => {
		const scope = runtime.createScope(metadata);
		return {
			run: scope.run,
			observeError: scope.observeError,
			finish: scope.finish,
			captureInput: scope.captureInput,
		};
	},
	trace: runtime.trace,
	getStats: runtime.getStats,
});

const withExecution = (
	client: RasputinClient,
	runtime: ExecutionRuntime,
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
	uninstallHandlers: () => void = () => {},
	policy?: AdaptiveRecordingPolicy,
	metrics?: FunctionMetricsBindings,
	executionMetrics?: ExecutionMetricsBindings,
): { client: RasputinNodeClient; startManifestUpload: () => void } => {
	const uninstallRuntime = installRuntime ? installAutomaticExecutionRuntime(runtime) : () => {};
	const manifestUpload = scheduleInstrumentationManifestUpload({
		...manifest,
		deferStart: true,
	});
	const execution = publicExecution(runtime);
	return {
		client: {
			...client,
			execution,
			getStats: () => ({ ...client.getStats(), recorder: execution.getStats() }),
			verifyConfiguration: manifestUpload.verify,
			captureException: (error: unknown, context?: CaptureContext) => {
				const result = client.captureException(error, context);
				manifestUpload.flushSoon();
				return result;
			},
			flush: async (timeoutMs?: number) => {
				const startedAt = Date.now();
				await client.flush(timeoutMs);
				if (timeoutMs === undefined) {
					await policy?.flush();
					await metrics?.exporter.flush();
					await executionMetrics?.exporter.flush();
					await manifestUpload.wait();
					return;
				}
				await policy?.flush(Math.max(0, timeoutMs - (Date.now() - startedAt)));
				await metrics?.exporter.flush(Math.max(0, timeoutMs - (Date.now() - startedAt)));
				await executionMetrics?.exporter.flush(Math.max(0, timeoutMs - (Date.now() - startedAt)));
				await manifestUpload.wait(Math.max(0, timeoutMs - (Date.now() - startedAt)));
			},
			close: async () => {
				uninstallHandlers();
				uninstallRuntime();
				runtime.close();
				manifestUpload.disconnect();
				const startedAt = Date.now();
				await policy?.close();
				await releaseFunctionMetricsBindings(metrics);
				await releaseExecutionMetricsBindings(executionMetrics);
				await client.close();
				await manifestUpload.wait(Math.max(0, 2_000 - (Date.now() - startedAt)));
			},
		},
		startManifestUpload: manifestUpload.start,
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

const requestScopes = new WeakMap<Request, ExecutionRuntimeScope>();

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

const CONTEXT_BODY = 'body';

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
	try {
		const {
			installGlobalHandlers: installProcessHandlers = options.installGlobalHandlers !== false,
			fetch,
			announceDeploy,
			installTransportSignalHandlers = options.installTransportSignalHandlers,
		} = hooks;

		const enabled = isClientEnabled(options);
		const activation = resolveClientActivation({
			enabled: options.enabled,
			dsn: options.dsn,
			projectApiKey: options.projectApiKey,
			apiUrl: options.apiUrl,
			release: options.release,
			environment: options.environment,
		});
		const recorderEnabled = enabled && options.executionRecorder?.enabled !== false;
		const durationSampling = options.dynamicDurationSampling === true;
		const metrics = activation.enabled
			? bindFunctionMetrics({
					clientEnabled: true,
					environment: activation.environment,
					release: activation.release,
					ingestToken: activation.ingestToken,
					apiUrl: activation.apiUrl,
					fetch,
					sampledMeasurementFormat: durationSampling,
				})
			: undefined;
		const executionMetrics = activation.enabled
			? bindExecutionMetrics({
					clientEnabled: true,
					environment: activation.environment,
					release: activation.release,
					ingestToken: activation.ingestToken,
					apiUrl: activation.apiUrl,
					fetch,
					sampledMeasurementFormat: durationSampling,
				})
			: undefined;
		const observeExecutions = recorderEnabled || Boolean(metrics) || Boolean(executionMetrics);
		const durationSampler =
			durationSampling && observeExecutions
				? createDynamicDurationSampleBuckets({ nowMs: () => Date.now() })
				: undefined;
		const { runtime, policy } = bindAdaptiveRecorder({
			executionRecorder: options.executionRecorder,
			recorderEnabled,
			dsn: options.dsn,
			projectApiKey: options.projectApiKey,
			apiUrl: options.apiUrl,
			release: options.release,
			environment: options.environment,
			fetch,
			enabled: options.enabled,
			sdkName: SDK_NAME,
			sdkVersion: SDK_VERSION,
			functionMetrics: metrics?.collector,
			executionMetrics: executionMetrics?.collector,
			durationSampler,
		});

		const client = createClient(options, {
			fetch,
			announceDeploy: false,
			installTransportSignalHandlers,
			sdkVersion: SDK_VERSION,
			sdkName: SDK_NAME,
			redactKeys: copyRedactKeys(options.executionRecorder?.redactKeys),
			resolveObservation: (observation) => runtime.getErrorState(observation),
		});

		let uninstallHandlers = () => {};
		const { client: wrappedClient, startManifestUpload } = withExecution(
			client,
			runtime,
			observeExecutions,
			{
				projectApiKey: options.projectApiKey,
				release: options.release,
				apiUrl: options.apiUrl,
				fetch,
				enabled,
				sourceRoot: options.sourceRoot,
				sourceRoots: options.sourceRoots,
				logSuccess: options.logSuccess,
			},
			() => uninstallHandlers(),
			policy,
			metrics,
			executionMetrics,
		);

		if (enabled && installProcessHandlers) {
			uninstallHandlers = installGlobalHandlers(wrappedClient);
		}

		// Announce after listen so a self-hosted API can reach its own /deploy.
		const plugin = buildPlugin(wrappedClient, runtime, observeExecutions).onStart(() => {
			startManifestUpload();
			if (!enabled || announceDeploy === false) return;
			const parsed = parseDsn(options.dsn);
			const apiUrl =
				typeof options.apiUrl === 'string' && options.apiUrl.trim()
					? options.apiUrl.trim()
					: parsed?.apiUrl;
			if (!apiUrl) return;
			scheduleAnnounceDeploy({
				deployUrl: resolveEndpointUrls(apiUrl).deployUrl,
				projectApiKey: options.projectApiKey,
				environment: options.environment,
				release: options.release,
				fetch,
			});
		});

		return {
			client: wrappedClient,
			plugin,
		};
	} catch {
		const client = createClient({ ...options, enabled: false });
		const runtime = createExecutionRecorder({ enabled: false });
		const { client: wrappedClient } = withExecution(client, runtime, false, {
			projectApiKey: options.projectApiKey,
			release: options.release,
			apiUrl: options.apiUrl,
			enabled: false,
			sourceRoot: options.sourceRoot,
			sourceRoots: options.sourceRoots,
			logSuccess: options.logSuccess,
		});
		return { client: wrappedClient, plugin: buildPlugin(wrappedClient, runtime, false) };
	}
}
