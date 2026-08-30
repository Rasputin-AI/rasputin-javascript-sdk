import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEAST_UPPER_BOUND, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import type { RawFrame } from '../parse-stack/raw-frame';
import type { ResolvedFrame, ResolveSourceMapsResult } from './resolved-frame';

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/i;
const SOURCEMAP_COMMENT =
	/(?:\/\/[#@][ \t]*sourceMappingURL=([^\s'"]+)|\/\*[#@][ \t]*sourceMappingURL=([^\s*'"]+)[ \t]*\*\/)\s*$/;

const mapCache = new Map<string, TraceMap | null>();

const toPath = (file: string) => {
	if (file.startsWith('file://')) {
		try {
			return fileURLToPath(file);
		} catch {
			return file;
		}
	}
	return file;
};

const isSourcePath = (file: string) => SOURCE_EXT.test(file);

const isResolvableFile = (file: string): boolean => {
	if (isSourcePath(file) || file === '<anonymous>' || file === 'native') return false;
	return !/^(node:|bun:|https?:|webpack:|blob:|data:|eval\b)/i.test(file);
};

const decodeDataUrl = (url: string): string | null => {
	const base64 = /^data:application\/json(?:;charset=[^;,]+)?;base64,(.+)$/i.exec(url);
	if (base64?.[1]) {
		try {
			return Buffer.from(base64[1], 'base64').toString('utf8');
		} catch {
			return null;
		}
	}
	const raw = /^data:application\/json(?:;charset=[^;,]+)?,(.+)$/i.exec(url);
	if (!raw?.[1]) return null;
	try {
		return decodeURIComponent(raw[1]);
	} catch {
		return null;
	}
};

const readMapPayload = async (generatedPath: string): Promise<string | null> => {
	let source: string;
	try {
		source = await readFile(generatedPath, 'utf8');
	} catch {
		return null;
	}

	const match = SOURCEMAP_COMMENT.exec(source);
	const comment = match?.[1] ?? match?.[2];

	if (comment?.startsWith('data:')) return decodeDataUrl(comment);

	if (comment) {
		try {
			return await readFile(join(dirname(generatedPath), comment), 'utf8');
		} catch {
			// fall through to *.map
		}
	}

	try {
		return await readFile(`${generatedPath}.map`, 'utf8');
	} catch {
		return null;
	}
};

const loadTraceMap = async (generatedPath: string): Promise<TraceMap | null> => {
	const cached = mapCache.get(generatedPath);
	if (cached !== undefined) return cached;

	const payload = await readMapPayload(generatedPath);
	if (!payload) {
		mapCache.set(generatedPath, null);
		return null;
	}

	try {
		const map = new TraceMap(payload);
		mapCache.set(generatedPath, map);
		return map;
	} catch {
		mapCache.set(generatedPath, null);
		return null;
	}
};

const isMapCandidate = (raw: RawFrame) =>
	raw.line !== undefined && isResolvableFile(raw.file) && !isSourcePath(raw.file);

const resolveFrame = async (raw: RawFrame): Promise<ResolvedFrame> => {
	const generated = { file: raw.file, line: raw.line, column: raw.column };
	const base: ResolvedFrame = { generated, function: raw.function };

	if (isSourcePath(raw.file)) {
		return { ...base, original: { ...generated } };
	}

	if (raw.line === undefined || !isResolvableFile(raw.file)) return base;

	const generatedPath = toPath(raw.file);
	const map = await loadTraceMap(generatedPath);
	if (!map) return base;

	const column = raw.column ?? 0;
	let pos = originalPositionFor(map, { line: raw.line, column });
	// column 0 often has no exact mapping — take the next mapping on the line
	if ((!pos.source || pos.line == null) && column === 0) {
		pos = originalPositionFor(map, { line: raw.line, column: 0, bias: LEAST_UPPER_BOUND });
	}
	if (!pos.source || pos.line == null) return base;

	return {
		...base,
		original: {
			file: isAbsolute(pos.source) ? pos.source : join(dirname(generatedPath), pos.source),
			line: pos.line,
			column: pos.column ?? undefined,
			name: pos.name ?? undefined,
		},
	};
};

/** Resolve generated frames to original source locations (flush-time, async). */
export const resolveSourceMaps = async (frames: RawFrame[]): Promise<ResolveSourceMapsResult> => {
	const resolved = await Promise.all(frames.map(resolveFrame));
	const candidateIndexes = frames.flatMap((raw, index) => (isMapCandidate(raw) ? [index] : []));
	const unresolvedGenerated =
		candidateIndexes.length > 0 &&
		candidateIndexes.every((index) => resolved[index]?.original === undefined);
	return {
		frames: resolved,
		resolution: resolved.some((f) => f.original) ? 'exact' : 'none',
		unresolvedGenerated,
	};
};

/** Clears the per-process TraceMap cache (tests). */
export const clearSourceMapCache = () => {
	mapCache.clear();
};
