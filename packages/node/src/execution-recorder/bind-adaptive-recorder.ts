import {
	type RasputinEnvironment,
	resolveClientActivation,
	resolveEndpointUrls,
	type TransportFetch,
} from '@rasputin-ai/core';
import type { ExecutionMetricsCollector } from '../execution-metrics/execution-metrics-collector';
import type { FunctionMetricsCollector } from '../function-metrics/function-metrics-collector';
import type { DurationSampler } from '../runtime-timing/dynamic-duration-sampling';
import type { AdaptiveRecordingPolicy } from './adaptive-recording-policy';
import { createExecutionRecorder } from './execution-recorder';
import type { ExecutionRecorderHooks } from './execution-recorder-hooks';
import type { ExecutionRecorderOptions, ExecutionRuntime } from './execution-recorder-types';
import { createExecutionRecordingCoordinator } from './execution-recording-sync';

export const bindAdaptiveRecorder = (input: {
	executionRecorder?: ExecutionRecorderOptions;
	recorderEnabled: boolean;
	dsn?: string;
	projectApiKey?: string;
	apiUrl?: string;
	release: string;
	environment: RasputinEnvironment;
	fetch?: TransportFetch;
	enabled?: boolean;
	sdkName: string;
	sdkVersion: string;
	scrubPII?: boolean;
	functionMetrics?: FunctionMetricsCollector;
	executionMetrics?: ExecutionMetricsCollector;
	durationSampler?: DurationSampler;
}): { runtime: ExecutionRuntime; policy?: AdaptiveRecordingPolicy } => {
	const options = input.executionRecorder;
	const adaptiveEnabled = options?.adaptive?.enabled === true;

	const activation = resolveClientActivation({
		enabled: input.enabled,
		dsn: input.dsn,
		projectApiKey: input.projectApiKey,
		apiUrl: input.apiUrl,
		release: input.release,
		environment: input.environment,
	});

	const coordinator =
		input.recorderEnabled && activation.enabled && options?.sessions !== false
			? createExecutionRecordingCoordinator({
					environment: activation.environment,
					ingestToken: activation.ingestToken,
					activateUrl: resolveEndpointUrls(activation.apiUrl).executionRecordingActivateUrl,
					syncUrl: resolveEndpointUrls(activation.apiUrl).executionRecordingSyncUrl,
					recordingsUrl: resolveEndpointUrls(activation.apiUrl).executionRecordingRecordingsUrl,
					sdkName: input.sdkName,
					sdkVersion: input.sdkVersion,
					release: activation.release,
					recorderOptions: options,
					scrubPII: input.scrubPII,
					mode: adaptiveEnabled ? 'adaptive' : 'full',
					fetch: input.fetch,
				})
			: undefined;

	const recorderHooks: ExecutionRecorderHooks = {};

	if (coordinator) {
		recorderHooks.policySnapshot = coordinator.peek;
		recorderHooks.onQualifyingFailure = adaptiveEnabled ? coordinator.activate : undefined;
		recorderHooks.getStats = coordinator.getStats;
		recorderHooks.sessionCaptureSnapshot = coordinator.peekSessions;
		recorderHooks.consumeSession = coordinator.consumeSession;
		recorderHooks.observeExecutionType = coordinator.observeType;
		recorderHooks.onSessionRecording = coordinator.enqueueRecording;
	}

	if (input.functionMetrics) recorderHooks.functionMetrics = input.functionMetrics;
	if (input.executionMetrics) recorderHooks.executionMetrics = input.executionMetrics;
	if (input.durationSampler) recorderHooks.durationSampler = input.durationSampler;

	const runtime = createExecutionRecorder(
		{ ...options, enabled: input.recorderEnabled },
		recorderHooks,
	);

	return { runtime, policy: coordinator };
};
