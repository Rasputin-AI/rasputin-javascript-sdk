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
};
