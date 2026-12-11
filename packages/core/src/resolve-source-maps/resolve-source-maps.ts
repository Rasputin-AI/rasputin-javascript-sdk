import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEAST_UPPER_BOUND, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import type { RawFrame } from '../parse-stack/raw-frame';
import type { SourceLocator } from '../source-identity/source-identity';
import {
	readBundledClasses,
	readBundledSources,
	withOriginalClassName,
	withoutBundlerSuffix,
} from './bundled-sources';
import type { ResolvedFrame, ResolveSourceMapsResult } from './resolved-frame';

type LoadedMap = {
	traceMap: TraceMap;
	bundledSources: Map<string, SourceLocator>;
	bundledClasses: Map<string, string>;
};

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/i;
const SOURCEMAP_COMMENT =
	/(?:\/\/[#@][ \t]*sourceMappingURL=([^\s'"]+)|\/\*[#@][ \t]*sourceMappingURL=([^\s*'"]+)[ \t]*\*\/)\s*$/;

const MAX_MAP_CACHE = 64;
const MAX_MAP_CACHE_BYTES = 32 * 1024 * 1024;

const mapCache = new Map<string, LoadedMap | null>();
const mapCacheBytesByPath = new Map<string, number>();
/** The frames of a stack are resolved at once, so they share a load that has not finished yet. */
const pendingMaps = new Map<string, Promise<LoadedMap | null>>();
let mapCacheBytes = 0;

const evictOldestMap = () => {
	const oldest = mapCache.keys().next().value;
	if (oldest === undefined) return false;
	mapCache.delete(oldest);
	mapCacheBytes = Math.max(0, mapCacheBytes - (mapCacheBytesByPath.get(oldest) ?? 0));
	mapCacheBytesByPath.delete(oldest);
	return true;
};

const setMapCache = (generatedPath: string, map: LoadedMap | null, bytes: number) => {
	const previous = mapCacheBytesByPath.get(generatedPath) ?? 0;
	if (mapCache.has(generatedPath)) {
		mapCache.delete(generatedPath);
		mapCacheBytes = Math.max(0, mapCacheBytes - previous);
		mapCacheBytesByPath.delete(generatedPath);
	}
	if (bytes > MAX_MAP_CACHE_BYTES) return;
	while (
		(mapCache.size >= MAX_MAP_CACHE || mapCacheBytes + bytes > MAX_MAP_CACHE_BYTES) &&
		evictOldestMap()
	) {
		// keep evicting until this map fits
	}
	if (mapCacheBytes + bytes > MAX_MAP_CACHE_BYTES) return;
	mapCache.set(generatedPath, map);
	mapCacheBytesByPath.set(generatedPath, bytes);
	mapCacheBytes += bytes;
};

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

const parseMap = (payload: string): LoadedMap => {
	const json = JSON.parse(payload);
	const traceMap = new TraceMap(json);

	return {
		traceMap,
		bundledSources: readBundledSources(traceMap, json),
		bundledClasses: readBundledClasses(json),
	};
};

const readTraceMap = async (generatedPath: string): Promise<LoadedMap | null> => {
	const payload = await readMapPayload(generatedPath);
	if (!payload) {
		setMapCache(generatedPath, null, 0);
		return null;
	}

	try {
		const map = parseMap(payload);
		setMapCache(generatedPath, map, payload.length);
		return map;
	} catch {
		setMapCache(generatedPath, null, payload.length);
		return null;
	}
};

const loadTraceMap = async (generatedPath: string): Promise<LoadedMap | null> => {
	const cached = mapCache.get(generatedPath);
	if (cached !== undefined) {
		const bytes = mapCacheBytesByPath.get(generatedPath) ?? 0;
		mapCache.delete(generatedPath);
		mapCacheBytesByPath.delete(generatedPath);
		mapCache.set(generatedPath, cached);
		mapCacheBytesByPath.set(generatedPath, bytes);
		return cached;
	}

	const pending = pendingMaps.get(generatedPath);
	if (pending) return pending;

	const load = readTraceMap(generatedPath).finally(() => pendingMaps.delete(generatedPath));
	pendingMaps.set(generatedPath, load);

	return load;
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
	const loaded = await loadTraceMap(generatedPath);
	if (!loaded) return base;

	const { traceMap, bundledSources, bundledClasses } = loaded;

	const column = raw.column ?? 0;
	let pos = originalPositionFor(traceMap, { line: raw.line, column });
	// column 0 often has no exact mapping — take the next mapping on the line
	if ((!pos.source || pos.line == null) && column === 0) {
		pos = originalPositionFor(traceMap, { line: raw.line, column: 0, bias: LEAST_UPPER_BOUND });
	}
	if (!pos.source || pos.line == null) return base;

	const original = {
		file: isAbsolute(pos.source) ? pos.source : join(dirname(generatedPath), pos.source),
		line: pos.line,
		column: pos.column ?? undefined,
		name: pos.name ?? undefined,
	};

	const bundledSource = bundledSources.get(pos.source);
	if (!bundledSource) return { ...base, original };

	return {
		...base,
		function: withoutBundlerSuffix(withOriginalClassName(base.function, bundledClasses)),
		// A mapped name is whatever is written at that position, often the function being called, so it
		// must not stand in for the name of a frame that has none.
		original: { ...original, name: undefined, source: bundledSource },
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
	pendingMaps.clear();
};
