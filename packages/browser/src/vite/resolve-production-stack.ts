/**
 * Remap a production stack through collected debug images and the manifest.
 *
 * Public source maps may be stripped; local artifacts still resolve original
 * files for fixture and pack-smoke checks.
 */
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import type { LocalArtifacts, ManifestFunction } from './artifacts';

type ResolvedFrame = {
	fileName: string;
	line?: number;
	column?: number;
	function?: ManifestFunction;
	original?: {
		source: string | null;
		line: number | null;
		column: number | null;
		name: string | null;
	};
};

type EncodedSourceMap = {
	version: 3;
	mappings: string;
	names?: string[];
	sources?: Array<string | null>;
	file?: string;
};

const isSourceMap = (value: unknown): value is EncodedSourceMap =>
	!!value &&
	typeof value === 'object' &&
	'version' in value &&
	value.version === 3 &&
	'mappings' in value &&
	typeof value.mappings === 'string';

const toTraceMap = (value: EncodedSourceMap): TraceMap =>
	new TraceMap({
		version: 3,
		mappings: value.mappings,
		names: value.names ?? [],
		sources: value.sources ?? [],
		...(value.file === undefined ? {} : { file: value.file }),
	});

const stackLines = [
	/^at (?<name>.+?) \((?<url>.*?):(?<line>\d+):(?<column>\d+)\)$/,
	/^at (?<url>https?:\/\/.*?):(?<line>\d+):(?<column>\d+)$/,
	/^(?<name>.+?)@(?<url>.*?):(?<line>\d+):(?<column>\d+)$/,
	/^(?<name>.+?)@(?<url>.*?):(?<line>\d+)$/,
	/^@(?<url>.*?):(?<line>\d+):(?<column>\d+)$/,
];

export const parseStackFrames = (stack: string) => {
	const frames: Array<{ name?: string; url: string; line: number; column: number }> = [];
	for (const line of stack.split('\n')) {
		const trimmed = line.trim();
		let match: RegExpExecArray | null = null;
		for (const pattern of stackLines) {
			match = pattern.exec(trimmed);
			if (match) break;
		}
		if (!match?.groups?.url || !match.groups.line) continue;
		frames.push({
			...(match.groups.name ? { name: match.groups.name } : {}),
			url: match.groups.url,
			line: Number(match.groups.line),
			column: Number(match.groups.column ?? 0),
		});
	}
	return frames;
};

const normalizePath = (value: string): string => value.replaceAll('\\', '/');

const pathMatchesSource = (source: string, path: string): boolean => {
	if (!source || !path) return false;
	return source === path || source.endsWith(`/${path}`);
};

const matchManifestFunction = (
	original:
		| {
				source: string | null;
				name: string | null;
				line: number | null;
		  }
		| undefined,
	frameName: string | undefined,
	functions: ManifestFunction[],
): ManifestFunction | undefined => {
	if (!original?.source) return undefined;
	const source = normalizePath(original.source);
	const name = original.name ?? frameName;
	if (!name) return undefined;
	const matches = functions.filter((fn) => {
		if (fn.name !== name) return false;
		const relative = fn.packageRelativePath ? normalizePath(fn.packageRelativePath) : '';
		const file = normalizePath(fn.filePath);
		return (
			(relative !== '' && pathMatchesSource(source, relative)) || pathMatchesSource(source, file)
		);
	});
	if (matches.length === 1) return matches[0];
	if (original.line == null) return undefined;
	const byLine = matches.filter((fn) => fn.line === original.line);
	return byLine.length === 1 ? byLine[0] : undefined;
};

export const resolveProductionStack = (
	stack: string,
	artifacts: LocalArtifacts,
): ResolvedFrame[] => {
	const maps = new Map<string, TraceMap>();
	for (const image of artifacts.debugImages) {
		if (!isSourceMap(image.map)) continue;
		maps.set(image.fileName, toTraceMap(image.map));
	}
	return parseStackFrames(stack).map((frame) => {
		const fileName = frame.url.split('/').pop() ?? frame.url;
		const map =
			maps.get(fileName) ??
			[...maps.entries()].find(([key]) => key.endsWith(`/${fileName}`) || key === fileName)?.[1];
		const original = map
			? originalPositionFor(map, { line: frame.line, column: frame.column })
			: undefined;
		const functionMatch = matchManifestFunction(original, frame.name, artifacts.functions);
		return {
			fileName,
			line: frame.line,
			column: frame.column,
			...(functionMatch ? { function: functionMatch } : {}),
			...(original
				? {
						original: {
							source: original.source,
							line: original.line,
							column: original.column,
							name: original.name,
						},
					}
				: {}),
		};
	});
};
