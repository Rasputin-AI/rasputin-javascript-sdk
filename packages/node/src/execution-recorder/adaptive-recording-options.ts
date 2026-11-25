import type { ExecutionRecorderOptions } from './execution-recorder-types';

export const DEFAULT_FULL_CAPTURE_DURATION_MS = 60 * 60 * 1000;
const MIN_FULL_CAPTURE_DURATION_MS = 1_000;
const MAX_FULL_CAPTURE_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export const resolveExecutionRecordingMode = (
	options?: Pick<ExecutionRecorderOptions, 'alwaysCaptureValues'>,
): 'full' | 'adaptive' => {
	return options?.alwaysCaptureValues === true ? 'full' : 'adaptive';
};

export const sanitizeFullCaptureDurationMs = (value: unknown): number => {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return DEFAULT_FULL_CAPTURE_DURATION_MS;
	}

	return Math.min(
		MAX_FULL_CAPTURE_DURATION_MS,
		Math.max(MIN_FULL_CAPTURE_DURATION_MS, Math.floor(value)),
	);
};
