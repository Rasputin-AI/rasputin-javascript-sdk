import type { FrameResolution, IngestStackFrame } from './create-ingest-event-types';

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/i;

const isAbsolutePath = (file: string) => file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file);

const isRuntimeFrame = (file: string) => !file || file === 'native' || /^(node:|bun:)/.test(file);

/** Downgrade confident-but-unusable source-map resolution before send. */
export const finalizeResolution = (
	resolution: FrameResolution,
	stackFrames: IngestStackFrame[],
): FrameResolution => {
	if (resolution !== 'exact') return resolution;

	const mapped = stackFrames.filter((frame) => !isRuntimeFrame(frame.filename));

	if (mapped.some((frame) => frame.filename.includes('..') || isAbsolutePath(frame.filename))) {
		return 'partial';
	}

	const resolvedSource = mapped.some((frame) => SOURCE_EXT.test(frame.filename));
	const hasInApp = stackFrames.some((frame) => frame.in_app);
	if (resolvedSource && !hasInApp) return 'partial';

	return 'exact';
};
