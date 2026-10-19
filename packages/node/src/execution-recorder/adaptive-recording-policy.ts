import type { AdaptiveActivationWindow } from './execution-recorder-hooks';
import type { ExecutionMetadata, ExecutionRecorderStats } from './execution-recorder-types';

export type AdaptiveRecordingPolicy = {
	peek: () => ReadonlyMap<string, number>;
	activate: (metadata: ExecutionMetadata, window: AdaptiveActivationWindow) => void;
	getStats: () => Pick<
		ExecutionRecorderStats,
		'adaptiveNotifyFailures' | 'adaptiveRefreshFailures' | 'lastAdaptiveFailureKind'
	>;
	flush: (timeoutMs?: number) => Promise<void>;
	close: () => Promise<void>;
};
