import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { foldSyntheticFrames } from '../parse-stack/fold-synthetic-frames';
import type { ResolvedFrame } from '../resolve-source-maps/resolved-frame';
import {
	type SourceLocator,
	type SourcePosition,
	sourceDisplayPath,
	sourceLocatorFromFile,
} from '../source-identity/source-identity';

type NormalizeFramesOptions = {
	/** Optional display root. Source identity does not depend on this directory being a Git root. */
	appRoot?: string;
};

export type Frame = {
	generated: { file: string; line?: number; column?: number };
	original?: { file: string; line?: number; column?: number; name?: string };
	function?: string;
	in_app: boolean;
	source?: SourcePosition;
};

const NON_SOURCE = new Set(['', 'native', '<anonymous>', 'unknown location']);

const toPosix = (path: string) => path.replaceAll('\\', '/');

const stripFileUrl = (file: string) => {
	if (!file.startsWith('file://')) return file;
	try {
		return fileURLToPath(file);
	} catch {
		return file.replace(/^file:\/\//, '');
	}
};

const isSchemePath = (file: string) =>
	NON_SOURCE.has(file) || /^(node:|bun:|https?:|webpack:|blob:|data:|eval\b)/i.test(file);

/**
 * Collapse `..`, strip query strings, and make paths repo-relative when under appRoot.
 */
const normalizeFile = (
	file: string,
	appRoot?: string,
): { file: string; absolute?: string; underRoot: boolean } => {
	if (!file || isSchemePath(file)) return { file, underRoot: false };

	const cleaned = toPosix(stripFileUrl(file)).split('?')[0]?.trim() ?? '';
	if (!cleaned || isSchemePath(cleaned)) return { file: cleaned, underRoot: false };

	const root = appRoot ? toPosix(resolve(appRoot)) : undefined;
	const absolute = toPosix(
		isAbsolute(cleaned) || /^[A-Za-z]:\//.test(cleaned)
			? resolve(cleaned)
			: resolve(root ?? process.cwd(), cleaned),
	);

	if (!root) return { file: cleaned, absolute, underRoot: false };
	if (absolute === root) return { file: '.', absolute, underRoot: true };

	const prefix = root.endsWith('/') ? root : `${root}/`;
	if (absolute.startsWith(prefix)) {
		return { file: absolute.slice(prefix.length), absolute, underRoot: true };
	}

	return { file: absolute, absolute, underRoot: false };
};

/** A package recorded at build time wins: a deployed bundle has no `package.json` to read it from. */
const originalLocator = (
	recorded: SourceLocator | undefined,
	absolute: string | undefined,
): SourceLocator | undefined => {
	if (recorded) return recorded;
	if (!absolute) return undefined;

	return sourceLocatorFromFile(absolute);
};

const isInApp = (
	file: string,
	absolute: string | undefined,
	underRoot: boolean,
	source: SourcePosition | undefined,
) => {
	if (isSchemePath(file)) return false;
	if (/(^|\/)node_modules\//.test(absolute ?? file)) return false;
	if (/^@rasputin-ai\/(?:core|node|elysia|express|fastify|hono)$/.test(source?.packageName ?? ''))
		return false;
	return underRoot || source !== undefined;
};

/** Normalize resolved frames: repo-relative paths + in_app (runs after source-map resolution). */
export const normalizeFrames = (
	frames: ResolvedFrame[],
	options: NormalizeFramesOptions,
): Frame[] => {
	const appRoot = options.appRoot;

	return foldSyntheticFrames(frames).map((frame) => {
		const generated = normalizeFile(frame.generated.file, appRoot);
		const original = frame.original ? normalizeFile(frame.original.file, appRoot) : undefined;

        const generatedSource = generated.absolute
			? sourceLocatorFromFile(generated.absolute)
			: undefined;

        const originalSource = originalLocator(frame.original?.source, original?.absolute);

		const preferred = original ?? generated;
		const locator = originalSource ?? generatedSource;
		const source = locator
			? {
					...locator,
					...((frame.original?.line ?? frame.generated.line) !== undefined
						? { line: frame.original?.line ?? frame.generated.line }
						: {}),
					...((frame.original?.column ?? frame.generated.column) !== undefined
						? { column: frame.original?.column ?? frame.generated.column }
						: {}),
				}
			: undefined;

		return {
			generated: {
				file:
					generatedSource && !generated.underRoot
						? sourceDisplayPath(generatedSource)
						: generated.file,
				line: frame.generated.line,
				column: frame.generated.column,
			},
			original: frame.original
				? {
						file:
							originalSource && !original?.underRoot
								? sourceDisplayPath(originalSource)
								: (original?.file ?? frame.original.file),
						line: frame.original.line,
						column: frame.original.column,
						name: frame.original.name,
					}
				: undefined,
			function: frame.function,
			in_app: isInApp(preferred.file, preferred.absolute, preferred.underRoot, source),
			...(source ? { source } : {}),
		};
	});
};
