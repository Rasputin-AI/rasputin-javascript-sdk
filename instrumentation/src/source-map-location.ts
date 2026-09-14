/**
 * Remaps generated line/column onto the original file. Unmapped compiler
 * output is dropped — a nearest-line fallback would land on <style> or blanks.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { originalPositionFor, type SourceMapInput, TraceMap } from '@jridgewell/trace-mapping';
import type { SourceLocation, SourceLocationMapper } from './transform-source';

const baseName = (path: string): string =>
	path.replaceAll('\\', '/').split('/').pop()?.split('?')[0] ?? '';

const isWindowsAbsolute = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path);

const sameSourceFile = (source: string, generatedPath: string): boolean => {
	const sourceName = baseName(source);
	const generatedName = baseName(generatedPath);
	return sourceName.length > 0 && sourceName === generatedName;
};

const toFilePath = (source: string, generatedPath: string): string => {
	if (sameSourceFile(source, generatedPath)) return generatedPath;
	if (source.startsWith('file:')) {
		try {
			return fileURLToPath(source);
		} catch {
			return generatedPath;
		}
	}
	// Node join() treats C:/foo as relative, so joining it onto a Vite directory
	// becomes src/lib/.../C:/Users/.../file.svelte.
	if (isWindowsAbsolute(source) || source.startsWith('/')) return source;
	return join(dirname(generatedPath), source);
};

const isSourceMapInput = (value: unknown): value is SourceMapInput => {
	if (typeof value === 'string') return true;
	if (!value || typeof value !== 'object') return false;
	return value instanceof TraceMap || 'mappings' in value;
};

export const createSourceMapLocationMapper = (
	generatedPath: string,
	map: unknown,
): SourceLocationMapper | undefined => {
	if (!isSourceMapInput(map)) return undefined;
	try {
		const traceMap = new TraceMap(map, pathToFileURL(generatedPath).href);
		return (generated: SourceLocation): SourceLocation | undefined => {
			let original = originalPositionFor(traceMap, {
				line: generated.line,
				column: Math.max(0, generated.column - 1),
			});
			if (!original.source || original.line == null) {
				original = originalPositionFor(traceMap, {
					line: generated.line,
					column: 0,
				});
			}
			if (!original.source || original.line == null) return undefined;
			return {
				filePath: toFilePath(original.source, generatedPath),
				line: original.line,
				column: (original.column ?? 0) + 1,
			};
		};
	} catch {
		return undefined;
	}
};
