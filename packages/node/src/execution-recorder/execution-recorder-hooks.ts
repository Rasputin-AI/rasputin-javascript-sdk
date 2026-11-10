import type { ExecutionMetricsCollector } from '../execution-metrics/execution-metrics-collector';
import type { FunctionMetricsCollector } from '../function-metrics/function-metrics-collector';
import type { DurationSampler } from '../runtime-timing/dynamic-duration-sampling';
import type {
	ExecutionMetadata,
	ExecutionRecorderStats,
	ExecutionState,
} from './execution-recorder-types';
import type { SafeSerializer } from './safe-serialize';

export type AdaptiveActivationWindow = {
	activatedAtMs: number;
	expiresAtMs: number;
};

export type AdaptivePolicySnapshot = ReadonlyMap<string, number>;

export type SessionCaptureView = {
	sessionId: string;
	expiresAtMs: number;
	serializer?: SafeSerializer;
	redactKeys?: string[];
	excludeSources?: string[];
	maxCapturedCallsPerFunction?: number;
	maxExecutionHoldMs?: number;
	scrubPII?: boolean;
};

type SessionCaptureSnapshot = ReadonlyMap<string, SessionCaptureView>;

export type SessionRecordingPayload = {
	sessionId: string;
	executionId: string;
	outcome: 'success' | 'error';
	runtimeState: ExecutionState;
	redactKeys?: string[];
	scrubPii?: boolean;
};

/** Test and init seams. Not part of public RasputinInit options. */
export type ExecutionRecorderHooks = {
	policySnapshot?: () => AdaptivePolicySnapshot;
	onQualifyingFailure?: (metadata: ExecutionMetadata, window: AdaptiveActivationWindow) => void;
	nowMs?: () => number;
	getStats?: () => Partial<ExecutionRecorderStats>;
	sessionCaptureSnapshot?: () => SessionCaptureSnapshot;
	consumeSession?: (executionKey: string, sessionId?: string) => SessionCaptureView | undefined;
	observeExecutionType?: (executionKey: string) => void;
	onSessionRecording?: (payload: SessionRecordingPayload) => void;
	/** In-memory function metrics. Still counted when the recorder journal is off. */
	functionMetrics?: FunctionMetricsCollector;
	/** In-memory execution metrics. Independent of recording and function metrics. */
	executionMetrics?: ExecutionMetricsCollector;
	/** Shared duration sampler. Owned by RasputinInit; stop() is idempotent. */
	durationSampler?: DurationSampler;
};
