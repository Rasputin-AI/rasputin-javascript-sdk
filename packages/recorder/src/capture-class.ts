/**
 * Compact capture-class codes used on encoded plans.
 *
 * Classification itself lives in instrumentation; this is the runtime
 * vocabulary only.
 */
export type CaptureClass = 'full' | 'structure' | 'skip' | 'reactive-sparse';

export const CAPTURE_CLASS_CODE = {
	full: 0,
	structure: 1,
	skip: 2,
	'reactive-sparse': 3,
} as const;

export const captureClassFromCode = (code: number): CaptureClass => {
	if (code === 1) return 'structure';
	if (code === 2) return 'skip';
	if (code === 3) return 'reactive-sparse';
	return 'full';
};
