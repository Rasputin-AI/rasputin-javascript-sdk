/**
 * Exact Rasputin transform source map from the applied edit list.
 *
 * Downstream Vite/Rollup maps compose with this. It is not a greedy character
 * alignment and does not own public-map policy.
 */
import { addSegment, GenMapping, toEncodedMap } from '@jridgewell/gen-mapping';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { compareEdits, type Edit } from './edits';

const SOURCEMAP_COMMENT =
	/(?:\/\/[#@][ \t]*sourceMappingURL=([^\s'"]+)|\/\*[#@][ \t]*sourceMappingURL=([^\s*'"]+)[ \t]*\*\/)\s*$/;

const TOKEN = /[\p{L}\p{N}_$]+|\S/gu;

const decodeInlineSourceMap = (url: string): string | undefined => {
	const base64 = /^data:application\/json(?:;charset=[^;,]+)?;base64,(.+)$/i.exec(url);
	if (base64?.[1]) {
		try {
			return Buffer.from(base64[1], 'base64').toString('utf8');
		} catch {
			return undefined;
		}
	}
	const raw = /^data:application\/json(?:;charset=[^;,]+)?,(.+)$/i.exec(url);
	if (!raw?.[1]) return undefined;
	try {
		return decodeURIComponent(raw[1]);
	} catch {
		return undefined;
	}
};

const upstreamTraceMap = (original: string): TraceMap | undefined => {
	const match = SOURCEMAP_COMMENT.exec(original);
	const url = match?.[1] ?? match?.[2];
	if (!url) return undefined;
	const payload = url.startsWith('data:') ? decodeInlineSourceMap(url) : undefined;
	if (!payload) return undefined;
	try {
		return new TraceMap(payload);
	} catch {
		return undefined;
	}
};

const lineStartsOf = (text: string): number[] => {
	const starts = [0];
	for (let index = 0; index < text.length; index++) {
		if (text[index] === '\n') starts.push(index + 1);
	}
	return starts;
};

const positionAt = (starts: number[], offset: number): { line: number; column: number } => {
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if ((starts[mid] ?? 0) <= offset) low = mid;
		else high = mid - 1;
	}
	return { line: low, column: offset - (starts[low] ?? 0) };
};

const sortedEdits = (edits: readonly Edit[]): Edit[] => [...edits].sort(compareEdits);

const originalOffsetToGenerated = (originalOffset: number, edits: readonly Edit[]): number => {
	let generated = originalOffset;
	for (const edit of edits) {
		const delta = edit.text.length - edit.deleteCount;
		if (originalOffset >= edit.position + edit.deleteCount) generated += delta;
		else if (originalOffset >= edit.position) generated = edit.position + edit.text.length;
	}
	return generated;
};

const tokenStartsOf = (text: string): number[] => {
    return Array.from(text.matchAll(TOKEN), (token) => token.index);
}

const mappingOffsets = (
	original: string,
	edits: readonly Edit[],
	everyToken: boolean,
): number[] => {
	const offsets = new Set<number>([0, original.length]);

    for (const start of lineStartsOf(original)) offsets.add(start);

    if (everyToken) {
		for (const start of tokenStartsOf(original)) offsets.add(start);
	}

    for (const edit of edits) {
		offsets.add(edit.position);
		offsets.add(edit.position + edit.deleteCount);
	}

    return [...offsets]
		.filter((offset) => offset >= 0 && offset <= original.length)
		.sort((left, right) => left - right);
};

export type ExactTransformMap = {
	version: 3;
	file: string;
	sources: string[];
	mappings: string;
	names?: string[];
};

const encodeColumnMappings = (
	original: string,
	generated: string,
	file: string,
	edits: readonly Edit[],
	everyToken = false,
): {
	sources: string[];
	mappings: string;
} => {
	const upstream = upstreamTraceMap(original);
	const sources = (
		upstream?.sources.filter((source): source is string => Boolean(source)) ?? [file]
	).filter((source, index, all) => all.indexOf(source) === index);
	if (sources.length === 0) sources.push(file);
	const applied = sortedEdits(edits);
	const originalStarts = lineStartsOf(original);
	const generatedStarts = lineStartsOf(generated);
	const map = new GenMapping({ file });
	const seen = new Set<string>();

    for (const originalOffset of mappingOffsets(original, edits, everyToken)) {
		const generatedOffset = Math.min(
			originalOffsetToGenerated(originalOffset, applied),
			generated.length,
		);
		const originalPosition = positionAt(originalStarts, originalOffset);
		const generatedPosition = positionAt(generatedStarts, generatedOffset);
		let source = sources[0] ?? file;
		let mappedLine = originalPosition.line;
		let mappedColumn = originalPosition.column;
		if (upstream) {
			const mapped = originalPositionFor(upstream, {
				line: originalPosition.line + 1,
				column: originalPosition.column,
			});
			if (mapped.source && mapped.line != null && mapped.column != null) {
				source = mapped.source;
				mappedLine = mapped.line - 1;
				mappedColumn = mapped.column;
			} else if (everyToken) {
				// Other tokens cover this line, so do not invent a position for this one.
				continue;
			}
		}
		const key = `${generatedPosition.line}:${generatedPosition.column}`;
		if (seen.has(key)) continue;
		seen.add(key);
		addSegment(
			map,
			generatedPosition.line,
			generatedPosition.column,
			source,
			mappedLine,
			mappedColumn,
		);
	}
	const encoded = toEncodedMap(map);
	return {
		sources: encoded.sources.filter((source): source is string => Boolean(source)),
		mappings: encoded.mappings,
	};
};

export const exactTransformMap = (
	original: string,
	generated: string,
	file: string,
	edits: readonly Edit[],
	everyToken = false,
): ExactTransformMap => {
	const withoutUpstream = generated.replace(SOURCEMAP_COMMENT, '');

    const { sources, mappings } = encodeColumnMappings(
		original,
		withoutUpstream,
		file,
		edits,
		everyToken,
	);

    return { version: 3, file, sources, mappings };
};

export const attachInlineSourceMap = (
	original: string,
	generated: string,
	filePath: string,
	edits: readonly Edit[],
	basenameOf: (path: string) => string,
	everyToken = false,
): string => {
	const file = basenameOf(filePath);
	const withoutUpstream = generated.replace(SOURCEMAP_COMMENT, '');

    const { sources, mappings } = encodeColumnMappings(
		original,
		withoutUpstream,
		file,
		edits,
		everyToken,
	);

    const comment = `/*# sourceMappingURL=data:application/json;base64,${Buffer.from(
		JSON.stringify({ version: 3, file, sources, mappings }),
	).toString('base64')} */`;

    return withoutUpstream.endsWith('\n')
		? `${withoutUpstream.slice(0, -1)}${comment}\n`
		: `${withoutUpstream}${comment}`;
};
