/**
 * Node/Bun composition root for error transport, process handlers, and the bounded execution
 * recorder. Centralizing this wiring keeps initialization fail-safe and ensures every capture path
 * attaches runtime state using the same limits and lifecycle rules.
 */
import { join } from 'node:path';
import {
	type CaptureContext,
	copyRedactKeys,
	createClient,
	type ExecutionMetricsOptions,
	type FunctionMetricsOptions,
	isClientEnabled,
	type RasputinClient,
	type RasputinClientStats,
	type RasputinOptions,
	resolveClientActivation,
	type SourceVerification,
	type TransportFetch,
} from '@rasputin-ai/core';
import { loadInstrumentationManifestIfPresent } from './auto-instrumentation/instrumentation-manifest-registry';
import { scheduleInstrumentationManifestUpload } from './auto-instrumentation/schedule-instrumentation-manifest-upload';
import {
	bindExecutionMetrics,
	type ExecutionMetricsBindings,
	releaseExecutionMetricsBindings,
} from './execution-metrics/bind-execution-metrics';
import {
	createExecutionRecorder,
	type ExecutionRecorderOptions,
	type ExecutionRecorderStats,
	type ExecutionRuntime,
	type RasputinExecution,
} from './execution-recorder';
import type { AdaptiveRecordingPolicy } from './execution-recorder/adaptive-recording-policy';
import { installAutomaticExecutionRuntime } from './execution-recorder/automatic-runtime';
import { bindAdaptiveRecorder } from './execution-recorder/bind-adaptive-recorder';
import {
	bindFunctionMetrics,
	type FunctionMetricsBindings,
	releaseFunctionMetricsBindings,
} from './function-metrics/bind-function-metrics';
import { installGlobalHandlers } from './install-global-handlers';
import { createDynamicDurationSampleBuckets } from './runtime-timing/dynamic-duration-sampling';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

export type RasputinNodeOptions = RasputinOptions & {
	/**
	 * Limits and redaction for the runtime recorder. Recording is on unless you
	 * set `enabled: false`. Successful requests and jobs are not kept.
	 */
	executionRecorder?: ExecutionRecorderOptions;
	/**
	 * Path to the JSON file `rasputin-instrument` writes at build time.
	 * Defaults to `RASPUTIN_INSTRUMENTATION_MANIFEST`, or
	 * `.rasputin/instrumentation-manifest.json` in the current working directory.
	 */
	instrumentationManifestPath?: string;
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
	/**
	 * Function-level counts, failures, and duration histograms. On with a
	 * valid client. Set `enabled: false` to turn them off. Independent of
	 * `executionRecorder`. A build key is optional; omit it to use the server
	 * artifact id or a process fallback.
	 */
	functionMetrics?: FunctionMetricsOptions;
	/**
	 * Execution-level counts, failures, and duration histograms. On with a
	 * valid client. Set `enabled: false` to turn them off. Independent of
	 * `executionRecorder` and `functionMetrics`.
	 */
	executionMetrics?: ExecutionMetricsOptions;
};

/** @internal Test seams omitted from the published declaration surface. */
type RasputinNodeHooks = {
	fetch?: TransportFetch;
};

export type RasputinNodeClientStats = RasputinClientStats & {
	/** What this process has recorded since it started. See `ExecutionRecorderStats`. */
	recorder: ExecutionRecorderStats;
};

export type RasputinNodeClient = Omit<RasputinClient, 'getStats'> & {
	/** Wrap background jobs, inspect recorder stats, or mark functions by hand. */
	execution: RasputinExecution;
	getStats: () => RasputinNodeClientStats;
	/**
	 * Check that every recorded source file maps to the Git commit in `release`.
	 * Call this from a deploy check, not on every request.
	 */
	verifyConfiguration: () => Promise<SourceVerification>;
};

const publicExecution = (runtime: ExecutionRuntime): RasputinExecution => ({
	createScope: (metadata) => {
		const scope = runtime.createScope(metadata);
		return {
			run: scope.run,
			observeError: scope.observeError,
			finish: scope.finish,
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
		enabled: boolean;
		sourceRoot?: string;
		sourceRoots?: Record<string, string>;
		logSuccess?: boolean;
	},
	uninstallHandlers: () => void = () => {},
	policy?: AdaptiveRecordingPolicy,
	metrics?: FunctionMetricsBindings,
	executionMetrics?: ExecutionMetricsBindings,
): RasputinNodeClient => {
	const uninstallRuntime = installRuntime ? installAutomaticExecutionRuntime(runtime) : () => {};
	const manifestUpload = scheduleInstrumentationManifestUpload(manifest);
	const execution = publicExecution(runtime);
	return {
		...client,
		execution,
		getStats: () => ({ ...client.getStats(), recorder: execution.getStats() }),
		verifyConfiguration: manifestUpload.verify,
		captureException: (error: unknown, context?: CaptureContext) => {
			const result = client.captureException(error, context);
			manifestUpload.flushSoon();
			return result;
		},
		flush: async (timeoutMs) => {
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
	};
};

/**
 * Boot the Node/Bun SDK: client + process global handlers.
 * Call once at process start. Never throws into the host app.
 *
 * @example
 * RasputinInit({
 *   dsn: process.env.RASPUTIN_DSN!,
 *   projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *   release: process.env.RASPUTIN_RELEASE!,
 *   environment: 'production',
 * });
 */
export function RasputinInit(options: RasputinNodeOptions): RasputinNodeClient;
/** @internal Test overload; omitted from the published declaration surface. */
export function RasputinInit(
	options: RasputinNodeOptions,
	hooks: RasputinNodeHooks,
): RasputinNodeClient;
export function RasputinInit(
	options: RasputinNodeOptions,
	hooks: RasputinNodeHooks = {},
): RasputinNodeClient {
	try {
		const enabled = isClientEnabled(options);
		const activation = resolveClientActivation(options);
		const recorderEnabled = enabled && options.executionRecorder?.enabled !== false;
		const durationSampling = options.dynamicDurationSampling === true;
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
			enabled: options.enabled,
			sdkName: SDK_NAME,
			sdkVersion: SDK_VERSION,
			scrubPII: options.scrubPII,
			fetch: hooks.fetch,
			functionMetrics: metrics?.collector,
			executionMetrics: executionMetrics?.collector,
			durationSampler,
		});

		const client = createClient(options, {
			sdkVersion: SDK_VERSION,
			sdkName: SDK_NAME,
			fetch: hooks.fetch,
			installTransportSignalHandlers: options.installTransportSignalHandlers,
			redactKeys: copyRedactKeys(options.executionRecorder?.redactKeys),
			resolveObservation: (observation) => runtime.getErrorState(observation),
		});

		if (enabled) {
			loadInstrumentationManifestIfPresent(
				options.instrumentationManifestPath ??
					process.env.RASPUTIN_INSTRUMENTATION_MANIFEST ??
					join(process.cwd(), '.rasputin', 'instrumentation-manifest.json'),
			);
		}

		let uninstallHandlers = () => {};
		const wrappedClient = withExecution(
			client,
			runtime,
			recorderEnabled || Boolean(metrics),
			{
				projectApiKey: options.projectApiKey,
				release: options.release,
				apiUrl: options.apiUrl,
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

		if (enabled && options.installGlobalHandlers !== false) {
			uninstallHandlers = installGlobalHandlers(wrappedClient);
		}

		return wrappedClient;
	} catch {
		return withExecution(
			createClient({ ...options, enabled: false }),
			createExecutionRecorder({ enabled: false }),
			false,
			{
				projectApiKey: options.projectApiKey,
				release: options.release,
				apiUrl: options.apiUrl,
				enabled: false,
				sourceRoot: options.sourceRoot,
				sourceRoots: options.sourceRoots,
				logSuccess: options.logSuccess,
			},
		);
	}
}
