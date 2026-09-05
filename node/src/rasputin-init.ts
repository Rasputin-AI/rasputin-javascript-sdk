/**
 * Node/Bun composition root for error transport, process handlers, and the bounded execution
 * recorder. Centralizing this wiring keeps initialization fail-safe and ensures every capture path
 * attaches runtime state using the same limits and lifecycle rules.
 */
import { join } from 'node:path';
import {
	type CaptureContext,
	createClient,
	isClientEnabled,
	type RasputinClient,
	type RasputinClientStats,
	type RasputinOptions,
	type SourceVerification,
} from '@rasputin-ai/core';
import { loadInstrumentationManifestIfPresent } from './auto-instrumentation/instrumentation-manifest-registry';
import { scheduleInstrumentationManifestUpload } from './auto-instrumentation/schedule-instrumentation-manifest-upload';
import {
	createExecutionRecorder,
	type ExecutionRecorderOptions,
	type ExecutionRecorderStats,
	type RasputinExecution,
} from './execution-recorder';
import { installAutomaticExecutionRuntime } from './execution-recorder/automatic-runtime';
import { installGlobalHandlers } from './install-global-handlers';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

export type RasputinNodeOptions = RasputinOptions & {
	/** Bounded runtime-state capture. Enabled by default; successful executions are discarded. */
	executionRecorder?: ExecutionRecorderOptions;
	/**
	 * Path to a build-time instrumentation manifest. Defaults to RASPUTIN_INSTRUMENTATION_MANIFEST
	 * or `.rasputin/instrumentation-manifest.json` in the current working directory.
	 */
	instrumentationManifestPath?: string;
};

export type RasputinNodeClientStats = RasputinClientStats & {
	/** Process-local recorder safety, truncation, and memory-pressure counters. */
	recorder: ExecutionRecorderStats;
};

export type RasputinNodeClient = Omit<RasputinClient, 'getStats'> & {
	execution: RasputinExecution;
	getStats: () => RasputinNodeClientStats;
	/** Verify package source locators against the configured Git repository and exact release. */
	verifyConfiguration: () => Promise<SourceVerification>;
};

const withExecution = (
	client: RasputinClient,
	execution: RasputinExecution,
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
		flush: async (timeoutMs) => {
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

/**
 * Boot the Node/Bun SDK: client + process global handlers.
 * Call once at process start. Never throws into the host app.
 *
 * @example
 * RasputinInit({
 *   projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
 *   release: process.env.RASPUTIN_RELEASE!,
 *   environment: process.env.NODE_ENV ?? 'development',
 *   enabled: ['staging', 'production'].includes(process.env.NODE_ENV ?? 'development'),
 * });
 */
export const RasputinInit = (options: RasputinNodeOptions): RasputinNodeClient => {
	try {
		const client = createClient(options, { sdkVersion: SDK_VERSION, sdkName: SDK_NAME });

		const recorderEnabled =
			isClientEnabled(options) && options.executionRecorder?.enabled !== false;

		const execution = createExecutionRecorder({
			...options.executionRecorder,
			enabled: recorderEnabled,
		});

		loadInstrumentationManifestIfPresent(
			options.instrumentationManifestPath ??
				process.env.RASPUTIN_INSTRUMENTATION_MANIFEST ??
				join(process.cwd(), '.rasputin', 'instrumentation-manifest.json'),
		);

		const wrappedClient = withExecution(client, execution, recorderEnabled, {
			projectApiKey: options.projectApiKey,
			release: options.release,
			apiUrl: options.apiUrl,
			enabled: isClientEnabled(options),
			sourceRoot: options.sourceRoot,
			sourceRoots: options.sourceRoots,
			logSuccess: options.logSuccess,
		});

		if (isClientEnabled(options)) {
			installGlobalHandlers(wrappedClient);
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
};
