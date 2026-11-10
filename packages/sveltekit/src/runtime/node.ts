/**
 * Node server-runtime adapter. Framework integrations call this contract;
 * Node-specific isolation, recorder install, and process lifetime stay here.
 */
import {
	type CaptureContext,
	copyRedactKeys,
	createClient,
	isClientEnabled,
	type RasputinClient,
	resolveClientActivation,
} from '@rasputin-ai/core';
import type { RasputinNodeOptions } from '@rasputin-ai/node';
import {
	type AdaptiveRecordingPolicy,
	bindAdaptiveRecorder,
	bindExecutionMetrics,
	bindFunctionMetrics,
	createDynamicDurationSampleBuckets,
	type ExecutionMetricsBindings,
	type ExecutionRuntime,
	type FunctionMetricsBindings,
	inertErrorObservation,
	installAutomaticExecutionRuntime,
	installGlobalHandlers,
	releaseExecutionMetricsBindings,
	releaseFunctionMetricsBindings,
	scheduleInstrumentationManifestUpload,
} from '@rasputin-ai/node/internal';
import { SDK_NAME, SDK_VERSION } from '../sdk-meta';
import type {
	ServerRuntime,
	ServerRuntimeCaptureContext,
	ServerRuntimeRequest,
	ServerRuntimeScope,
	ServerRuntimeStartContext,
} from '../shared/server-runtime';

export type NodeServerRuntimeOptions = RasputinNodeOptions;

/** @internal Test seams omitted from the published declaration surface. */
export type NodeServerRuntimeHooks = {
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	announceDeploy?: boolean;
	installTransportSignalHandlers?: boolean;
	installGlobalHandlers?: boolean;
};

const inertScope = (): ServerRuntimeScope => ({
	run: (callback) => callback(),
	observeError: () => inertErrorObservation(),
	finish: () => {},
});

const publicScope = (
	runtime: ExecutionRuntime,
	request: ServerRuntimeRequest,
): ServerRuntimeScope => {
	try {
		const scope = runtime.createScope({
			kind: 'http',
			request: {
				method: request.method,
				...(request.route ? { route: request.route } : {}),
			},
		});
		return {
			run: scope.run,
			observeError: scope.observeError,
			finish: (metadata) => {
				scope.finish(
					metadata?.status === undefined ? undefined : { request: { status: metadata.status } },
				);
			},
		};
	} catch {
		return inertScope();
	}
};

const bindClient = (
	client: RasputinClient,
	runtime: ExecutionRuntime,
	installRuntime: boolean,
	manifest: {
		projectApiKey: string;
		release: string;
		apiUrl?: string;
		fetch?: NodeServerRuntimeHooks['fetch'];
		enabled: boolean;
		sourceRoot?: string;
		sourceRoots?: Record<string, string>;
		logSuccess?: boolean;
	},
	uninstallHandlers: () => void,
	policy?: AdaptiveRecordingPolicy,
	metrics?: FunctionMetricsBindings,
	executionMetrics?: ExecutionMetricsBindings,
): {
	client: RasputinClient;
	close: () => Promise<void>;
} => {
	const uninstallRuntime = installRuntime ? installAutomaticExecutionRuntime(runtime) : () => {};
	const manifestUpload = scheduleInstrumentationManifestUpload({
		...manifest,
		deferStart: true,
	});
	if (manifest.enabled) manifestUpload.start();
	const shutdown = async () => {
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
	};
	return {
		client: {
			...client,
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
			close: shutdown,
		},
		close: shutdown,
	};
};

const createBoundRuntime = (
	options: NodeServerRuntimeOptions,
	hooks: NodeServerRuntimeHooks,
	capture: boolean,
): {
	runtime: ExecutionRuntime;
	client: RasputinClient;
	close: () => Promise<void>;
} => {
	const enabled = capture && isClientEnabled(options);
	const recorderEnabled = enabled && options.executionRecorder?.enabled !== false;
	const durationSampling = options.dynamicDurationSampling === true;

	const activation = resolveClientActivation({
		enabled: options.enabled === false || !capture ? false : options.enabled,
		dsn: options.dsn,
		projectApiKey: options.projectApiKey,
		apiUrl: options.apiUrl,
		release: options.release,
		environment: options.environment,
	});

	const metrics = activation.enabled
		? bindFunctionMetrics({
				options: options.functionMetrics,
				clientEnabled: true,
				environment: activation.environment,
				release: activation.release,
				ingestToken: activation.ingestToken,
				apiUrl: activation.apiUrl,
				fetch: hooks.fetch,
				sampledMeasurementFormat: durationSampling,
			})
		: undefined;

	const executionMetrics = activation.enabled
		? bindExecutionMetrics({
				options: options.executionMetrics,
				clientEnabled: true,
				environment: activation.environment,
				release: activation.release,
				ingestToken: activation.ingestToken,
				apiUrl: activation.apiUrl,
				fetch: hooks.fetch,
				sampledMeasurementFormat: durationSampling,
			})
		: undefined;

	const durationSampler =
		durationSampling && (recorderEnabled || Boolean(metrics) || Boolean(executionMetrics))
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
		fetch: hooks.fetch,
		enabled: options.enabled === false || !capture ? false : options.enabled,
		sdkName: SDK_NAME,
		sdkVersion: SDK_VERSION,
		scrubPII: options.scrubPII,
		functionMetrics: metrics?.collector,
		executionMetrics: executionMetrics?.collector,
		durationSampler,
	});

	const client = createClient(
		{ ...options, enabled },
		{
			fetch: hooks.fetch,
			announceDeploy: capture && hooks.announceDeploy !== false,
			installTransportSignalHandlers:
				hooks.installTransportSignalHandlers ?? options.installTransportSignalHandlers,
			sdkVersion: SDK_VERSION,
			sdkName: SDK_NAME,
			redactKeys: copyRedactKeys(options.executionRecorder?.redactKeys),
			resolveObservation: (observation) => runtime.getErrorState(observation),
		},
	);
	let uninstallHandlers = () => {};
	const bound = bindClient(
		client,
		runtime,
		recorderEnabled || Boolean(metrics),
		{
			projectApiKey: options.projectApiKey,
			release: options.release,
			apiUrl: options.apiUrl,
			fetch: hooks.fetch,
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
	if (enabled && (hooks.installGlobalHandlers ?? options.installGlobalHandlers) === true) {
		uninstallHandlers = installGlobalHandlers(bound.client);
	}
	return { runtime, client: bound.client, close: bound.close };
};

/**
 * SvelteKit reports through `handleError`. Process-global
 * `uncaughtException` / `unhandledRejection` handlers stay off unless
 * `installGlobalHandlers` is explicitly true.
 */
export function node(options: NodeServerRuntimeOptions): ServerRuntime;
/** @internal Test overload; omitted from the published declaration surface. */
export function node(
	options: NodeServerRuntimeOptions,
	hooks: NodeServerRuntimeHooks,
): ServerRuntime;
export function node(
	options: NodeServerRuntimeOptions,
	hooks: NodeServerRuntimeHooks = {},
): ServerRuntime {
	let started: ReturnType<typeof createBoundRuntime> | undefined;
	let startedLive = false;
	const ensureStarted = (capture: boolean) => {
		if (started && (startedLive || !capture)) return started;
		try {
			started = createBoundRuntime(options, hooks, capture);
			startedLive = capture;
		} catch {
			started = createBoundRuntime({ ...options, enabled: false }, hooks, false);
			startedLive = false;
		}
		return started;
	};

	return {
		start: (context: ServerRuntimeStartContext) => {
			try {
				ensureStarted(context.capture);
			} catch {
				// Initialization failures stay inert.
			}
		},
		createRequestScope: (request: ServerRuntimeRequest) => {
			try {
				const current = started;
				if (!current) return inertScope();
				return publicScope(current.runtime, request);
			} catch {
				return inertScope();
			}
		},
		captureException: (error: unknown, context?: ServerRuntimeCaptureContext) => {
			try {
				started?.client.captureException(error, context);
			} catch {
				// SDK must never throw into the host app.
			}
		},
		flush: async (timeoutMs?: number) => {
			try {
				await started?.client.flush(timeoutMs);
			} catch {
				// Shutdown must not fail the host.
			}
		},
		close: async () => {
			try {
				await started?.close();
			} catch {
				// Shutdown must not fail the host.
			} finally {
				started = undefined;
			}
		},
	};
}
