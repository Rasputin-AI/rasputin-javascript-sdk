import {
	resolveClientActivation,
	resolveEndpointUrls,
	type TransportFetch,
} from '@rasputin-ai/core';
import { sanitizeRecorderMode } from './adaptive-recording-options';
import type { AdaptiveRecordingPolicy } from './adaptive-recording-policy';
import { createExecutionRecorder } from './execution-recorder';
import type { ExecutionRecorderOptions, ExecutionRuntime } from './execution-recorder-types';
import { createExecutionRecordingCoordinator } from './execution-recording-sync';

export const bindAdaptiveRecorder = (input: {
	executionRecorder?: ExecutionRecorderOptions;
	recorderEnabled: boolean;
	dsn?: string;
	projectApiKey?: string;
	apiUrl?: string;
	release: string;
	environment?: string;
	fetch?: TransportFetch;
	enabled?: boolean;
	sdkName?: string;
	sdkVersion?: string;
	scrubPII?: boolean;
}): { runtime: ExecutionRuntime; policy?: AdaptiveRecordingPolicy } => {
	const options = input.executionRecorder;
	const mode = sanitizeRecorderMode(options?.mode);

	const activation = resolveClientActivation({
		enabled: input.enabled,
		dsn: input.dsn,
		projectApiKey: input.projectApiKey,
		apiUrl: input.apiUrl,
		release: input.release,
	});

	const coordinator =
		input.recorderEnabled && activation.enabled
			? createExecutionRecordingCoordinator({
					environment: input.environment ?? '',
					ingestToken: activation.ingestToken,
					activateUrl: resolveEndpointUrls(activation.apiUrl).executionRecordingActivateUrl,
					syncUrl: resolveEndpointUrls(activation.apiUrl).executionRecordingSyncUrl,
					recordingsUrl: resolveEndpointUrls(activation.apiUrl).executionRecordingRecordingsUrl,
					sdkName: input.sdkName ?? '@rasputin-ai/node',
					sdkVersion: input.sdkVersion ?? '0.0.0',
					release: activation.release,
					recorderOptions: options,
					scrubPII: input.scrubPII,
					mode,
					fetch: input.fetch,
				})
			: undefined;

	const runtime = createExecutionRecorder(
		{ ...options, enabled: input.recorderEnabled },
		coordinator
			? {
					policySnapshot: coordinator.peek,
					onQualifyingFailure: mode === 'adaptive' ? coordinator.activate : undefined,
					getStats: coordinator.getStats,
					sessionCaptureSnapshot: coordinator.peekSessions,
					consumeSession: coordinator.consumeSession,
					observeExecutionType: coordinator.observeType,
					onSessionRecording: coordinator.enqueueRecording,
				}
			: undefined,
	);

	return { runtime, policy: coordinator };
};
