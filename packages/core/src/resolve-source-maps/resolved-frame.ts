import type { SourceLocator } from '../source-identity/source-identity';

/** A file position before or after source-map resolution. */
type FramePosition = {
	file: string;
	line?: number;
	column?: number;
};

/**
 * Frame after source-map resolution (Step 2).
 * Pass to `normalizeFrames` for repo-relative paths + `in_app`.
 */
export type ResolvedFrame = {
	generated: FramePosition;
	/** `source` is only set when the source map says which package the file came from. */
	original?: FramePosition & { name?: string; source?: SourceLocator };
	function?: string;
};

export type ResolveSourceMapsResult = {
	frames: ResolvedFrame[];
	resolution: 'exact' | 'none';
	/** True when at least one generated .js frame had no resolvable map. */
	unresolvedGenerated: boolean;
};
