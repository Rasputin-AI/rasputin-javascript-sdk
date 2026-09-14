/**
 * Ordered source-edit model used by both Node and browser emitters.
 *
 * Collect every rewrite first, then apply once. Containment order lives here;
 * target-specific emit does not.
 */
export type EditKind = 'replace' | 'open' | 'close';

export type Edit = {
	position: number;
	text: string;
	deleteCount: number;
	depth: number;
	width: number;
	kind: EditKind;
};

const isIdentContinue = (code: number) =>
	(code >= 48 && code <= 57) ||
	(code >= 65 && code <= 90) ||
	(code >= 97 && code <= 122) ||
	code === 36 ||
	code === 95;

const isIdentStart = (code: number) =>
	(code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95;

export const separateFromPreviousToken = (
	source: string,
	position: number,
	text: string,
): string => {
	if (position <= 0 || text.length === 0) return text;
	if (isIdentContinue(source.charCodeAt(position - 1)) && isIdentStart(text.charCodeAt(0))) {
		return ` ${text}`;
	}
	return text;
};

export const uniqueName = (source: string, base: string) => {
	let name = base;
	while (source.includes(name)) name += '_';
	return name;
};

export const wrap = (
	edits: Edit[],
	start: number,
	end: number,
	open: string,
	close: string,
	depth: number,
) => {
	const width = Math.max(0, end - start);
	edits.push({ position: start, text: open, deleteCount: 0, depth, width, kind: 'open' });
	edits.push({ position: end, text: close, deleteCount: 0, depth, width, kind: 'close' });
};

export const compareEdits = (left: Edit, right: Edit): number => {
	if (left.position !== right.position) return right.position - left.position;
	if (left.kind !== right.kind) {
		const rank = { replace: 0, close: 1, open: 2 } as const;
		return rank[left.kind] - rank[right.kind];
	}
	if (left.kind === 'close') {
		if (left.width !== right.width) return right.width - left.width;
		return left.depth - right.depth;
	}
	if (left.kind === 'open') {
		if (left.width !== right.width) return left.width - right.width;
		return right.depth - left.depth;
	}
	return 0;
};

export const applyEdits = (source: string, edits: readonly Edit[]): string => {
	const ordered = [...edits].sort(compareEdits);
	let transformed = source;
	for (const edit of ordered) {
		const text = separateFromPreviousToken(transformed, edit.position, textOf(edit));
		transformed = `${transformed.slice(0, edit.position)}${text}${transformed.slice(edit.position + edit.deleteCount)}`;
	}
	return transformed;
};

const textOf = (edit: Edit): string => edit.text;
