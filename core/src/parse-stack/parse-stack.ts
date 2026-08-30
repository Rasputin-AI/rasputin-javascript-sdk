import type { RawFrame } from './raw-frame';

/** V8 / Chrome / Bun: `at fn(loc)` — paren required; bare `at file:line` uses NODE. */
const V8 =
	/^\s*at (?<fn>.*?) ?\((?<loc>(?:file|https?|blob|native|eval|webpack|rsc|node|bun|data|<anonymous>|\/|[a-z]:\\|\\\\).*?)(?::(?<line>\d+))?(?::(?<col>\d+))?\)?\s*$/i;

const V8_EVAL = /\((?<loc>\S+)(?::(?<line>\d+))(?::(?<col>\d+))\)/;

/**
 * Node fallback: scheme-less paths + location-only `at file:line:col`.
 * Function name must be followed by a space so
 * `at http://host/file.js:1:2` does not treat `http:` as the method name.
 */
const NODE =
	/^\s*at (?:(?<fn>(?:\[object object\])?[^\\/]+(?: \[as \S+\])?) )?\(?(?<loc>.+?):(?<line>\d+)(?::(?<col>\d+))?\)?\s*$/i;

/** JavaScriptCore / Safari: `fn@file:line:col` */
const JSC = /^\s*(?:(?<fn>[^@]*)(?:\(.*?\))?@)?(?<loc>\S.*?):(?<line>\d+)(?::(?<col>\d+))?\s*$/i;

const convertToNumber = (value: string | undefined) => {
	if (value === undefined || value === '') return undefined;
	const n = Number(value);
	return Number.isFinite(n) ? n : undefined;
};

const cleanFunctionName = (fn: string | undefined) => {
	if (!fn) return undefined;
	const trimmed = fn.trim();
	if (!trimmed || trimmed === '<anonymous>' || trimmed === '<unknown>') return undefined;
	return trimmed.startsWith('async ') ? trimmed.slice(6) || undefined : trimmed;
};

const cleanFilePath = (loc: string) => {
	if (loc.startsWith('file:///')) {
		const rest = loc.slice('file://'.length);
		return /^\/[A-Za-z]:/.test(rest) ? rest.slice(1) : rest;
	}
	if (loc.startsWith('file://')) return loc.slice('file://'.length);
	return loc.startsWith('native') ? 'native' : loc;
};

const createFrame = (
	fn: string | undefined,
	loc: string,
	line?: string,
	col?: string,
): RawFrame => ({
	file: cleanFilePath(loc),
	function: cleanFunctionName(fn),
	line: convertToNumber(line),
	column: convertToNumber(col),
});

const parseV8 = (line: string): RawFrame | null => {
	const g = V8.exec(line)?.groups;
	if (!g?.loc) return null;

	if (g.loc.startsWith('eval')) {
		const inner = V8_EVAL.exec(g.loc)?.groups;
		if (inner?.loc) return createFrame(g.fn, inner.loc, inner.line, inner.col);
	}

	return createFrame(g.fn, g.loc, g.line, g.col);
};

const parseNode = (line: string): RawFrame | null => {
	const g = NODE.exec(line)?.groups;
	return g?.loc ? createFrame(g.fn, g.loc, g.line, g.col) : null;
};

const parseJsc = (line: string): RawFrame | null => {
	if (!line.includes('@')) return null;
	const g = JSC.exec(line)?.groups;
	return g?.loc ? createFrame(g.fn, g.loc, g.line, g.col) : null;
};

const parseLine = (line: string) => parseV8(line) ?? parseNode(line) ?? parseJsc(line);

/** Parse Error.stack into frames (throw site first for V8/Bun). */
export const parseStack = (stack: string): RawFrame[] => {
	const frames: RawFrame[] = [];
	for (const line of stack.split(/\r?\n/)) {
		const parsed = parseLine(line);
		if (parsed) frames.push(parsed);
	}
	return frames;
};
