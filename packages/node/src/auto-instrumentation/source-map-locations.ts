/**
 * Node usually loads emitted JavaScript rather than the customer's TypeScript. Resolving locations
 * before inserting recorder hooks keeps function IDs useful in source-oriented investigation and IDE
 * views. Failure is intentionally silent: a missing or malformed map must never prevent startup.
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LEAST_UPPER_BOUND, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import type { SourceLocation, SourceLocationMapper } from '@rasputin-ai/instrumentation';

const sourceMapComment =
	/(?:\/\/[#@][ \t]*sourceMappingURL=([^\s'"]+)|\/\*[#@][ \t]*sourceMappingURL=([^\s*'"]+)[ \t]*\*\/)\s*$/;

const decodeDataUrl = (url: string): string | undefined => {
	const base64 = /^data:application\/json(?:;charset=[^;,]+)?;base64,(.+)$/i.exec(url);
	if (base64?.[1]) return Buffer.from(base64[1], 'base64').toString('utf8');
	const raw = /^data:application\/json(?:;charset=[^;,]+)?,(.+)$/i.exec(url);
	return raw?.[1] ? decodeURIComponent(raw[1]) : undefined;
};

const sourceMapFor = (generatedPath: string, source: string) => {
	const match = sourceMapComment.exec(source);
	const reference = match?.[1] ?? match?.[2];
	if (reference?.startsWith('data:')) {
		const payload = decodeDataUrl(reference);
		return payload ? { payload, mapUrl: pathToFileURL(generatedPath).href } : undefined;
	}

	const mapPath = reference ? resolve(dirname(generatedPath), reference) : `${generatedPath}.map`;
	return {
		payload: readFileSync(mapPath, 'utf8'),
		mapUrl: pathToFileURL(mapPath).href,
	};
};

const toFilePath = (source: string, generatedPath: string): string => {
	if (source.startsWith('file:')) return fileURLToPath(source);
	return isAbsolute(source) ? source : join(dirname(generatedPath), source);
};

export const sourceMapPayloadOf = (generatedPath: string, source: string): string => {
	try {
		return sourceMapFor(generatedPath, source)?.payload ?? '';
	} catch {
		return '';
	}
};

/** Moves the module's own source map inline, where the transform finds it and composes with it. */
export const withInlineSourceMap = (code: string, filePath: string): string => {
	const map = sourceMapPayloadOf(filePath, code);
	if (!map) return code;

	const encoded = Buffer.from(map).toString('base64');

	return `${code}\n//# sourceMappingURL=data:application/json;base64,${encoded}\n`;
};

export const createSourceMapLocationMapper = (
	generatedPath: string,
	source: string,
): SourceLocationMapper | undefined => {
	try {
		const sourceMap = sourceMapFor(generatedPath, source);
		if (!sourceMap) return undefined;
		const traceMap = new TraceMap(sourceMap.payload, sourceMap.mapUrl);

		return (generated: SourceLocation): SourceLocation | undefined => {
			let original = originalPositionFor(traceMap, {
				line: generated.line,
				column: Math.max(0, generated.column - 1),
			});
			if (!original.source || original.line == null) {
				original = originalPositionFor(traceMap, {
					line: generated.line,
					column: 0,
					bias: LEAST_UPPER_BOUND,
				});
			}
			// Compiler helpers have no original location. Leaving them uninstrumented prevents generated
			// decorator/runtime machinery from polluting the customer's call tree.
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
