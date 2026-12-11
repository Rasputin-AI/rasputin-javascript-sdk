/**
 * Shared Node/Bun composition root. Framework packages supply SDK identity and decide when
 * process handlers, manifest upload, and deploy announcement start.
 */
import { join } from 'node:path';
import {
	type CaptureContext,
	copyRedactKeys,
	createClient,
	isClientEnabled,
	type RasputinClient,
	type RasputinClientStats,
	type RasputinOptions,
	resolveClientActivation,
	resolveEndpointUrls,
	type SourceVerification,
	scheduleAnnounceDeploy,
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
	 * Time a sample of calls instead of every call, to keep overhead low.
	 * Default true; only false turns it off, which times every eligible call
	 * and execution.
	 *
	 * Every call, execution, and failure is still counted. Function metrics,
	 * execution metrics, and lightweight execution recording share one
	 * progressive schedule. Function durations are keyed by function, direct
	 * caller, and execution type. Execution durations use a separate counter
	 * per execution type so they cannot move function sampling. Counters reset
	 * hourly. After 5,000 samples the tail rate still samples. Selected
	 * sessions, activations, and full capture still record every duration;
	 * metric duration statistics follow this schedule so incident traffic does
	 * not bias aggregates.
	 */
	dynamicDurationSampling?: boolean;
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

export type RasputinRuntimeConfig = {
	sdkName: string;
	sdkVersion: string;
	fetch?: TransportFetch;
	installGlobalHandlers?: boolean;
	installTransportSignalHandlers?: boolean;
	announceDeploy?: boolean;
	deferStartupWork?: boolean;
};

export type RasputinRuntimeHandle = {
	client: RasputinNodeClient;
	runtime: ExecutionRuntime;
	observeExecutions: boolean;
	startStartupWork: () => void;
};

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

const wrapClient = (
	client: RasputinClient,
	runtime: ExecutionRuntime,
	installRuntime: boolean,
	manifest: {
		projectApiKey: string;
		release: string;
		apiUrl?: string;
		fetch?: TransportFetch;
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
		},
		startManifestUpload: manifestUpload.start,
	};
};

const inertHandle = (options: RasputinNodeOptions): RasputinRuntimeHandle => {
	const runtime = createExecutionRecorder({ enabled: false });
	const { client } = wrapClient(createClient({ ...options, enabled: false }), runtime, false, {
		projectApiKey: options.projectApiKey,
		release: options.release,
		apiUrl: options.apiUrl,
		enabled: false,
		sourceRoot: options.sourceRoot,
		sourceRoots: options.sourceRoots,
		logSuccess: options.logSuccess,
	});

	return {
		client,
		runtime,
		observeExecutions: false,
		startStartupWork: () => {},
	};
};

export const createRasputinRuntime = (
	options: RasputinNodeOptions,
	config: RasputinRuntimeConfig,
): RasputinRuntimeHandle => {
	try {
		const enabled = isClientEnabled(options);
		const activation = resolveClientActivation(options);
		const recorderEnabled = enabled && options.executionRecorder?.enabled !== false;
		const durationSampling = options.dynamicDurationSampling !== false;
		const fetch = config.fetch;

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
			enabled: options.enabled,
			sdkName: config.sdkName,
			sdkVersion: config.sdkVersion,
			fetch,
			functionMetrics: metrics?.collector,
			executionMetrics: executionMetrics?.collector,
			durationSampler,
		});

		const client = createClient(options, {
			sdkVersion: config.sdkVersion,
			sdkName: config.sdkName,
			fetch,
			announceDeploy: false,
			installTransportSignalHandlers:
				config.installTransportSignalHandlers ?? options.installTransportSignalHandlers,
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
		const { client: wrappedClient, startManifestUpload } = wrapClient(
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

		const installProcessHandlers =
			(config.installGlobalHandlers ?? options.installGlobalHandlers) !== false;
		if (enabled && installProcessHandlers) {
			uninstallHandlers = installGlobalHandlers(wrappedClient);
		}

		let started = false;
		const startStartupWork = () => {
			if (started) return;
			started = true;
			startManifestUpload();

			if (!enabled || config.announceDeploy === false || !activation.enabled) return;
			scheduleAnnounceDeploy({
				deployUrl: resolveEndpointUrls(activation.apiUrl).deployUrl,
				projectApiKey: activation.projectApiKey,
				environment: activation.environment,
				release: activation.release,
				fetch,
			});
		};

		if (!config.deferStartupWork) startStartupWork();

		return {
			client: wrappedClient,
			runtime,
			observeExecutions,
			startStartupWork,
		};
	} catch {
		return inertHandle(options);
	}
};
