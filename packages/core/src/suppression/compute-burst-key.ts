import type { Frame } from '../normalize-frames/normalize-frames';
import { parameterizeMessage } from './parameterize-message';

const FRAME_COUNT = 4;

const preferredFile = (frame: Frame) => (frame.original ?? frame.generated).file;

const normalizeFunction = (raw: string | null | undefined): string => {
	if (!raw) return '';

	const name = raw.trim();
	if (name === '<anonymous>' || name === 'anonymous') return '';

	return name
		.replace(/^(async|new|get|set|bound)\s+/, '')
		.replace(/^Object\./, '')
		.replace(/\s+\[as .+\]$/, '');
};

const collapseConsecutive = (frames: Frame[]): Frame[] => {
	const out: Frame[] = [];
	let previousKey: string | null = null;

	for (const frame of frames) {
		const file = preferredFile(frame);
		const fn = normalizeFunction(frame.function ?? frame.original?.name);
		const key = `${file}#${fn}`;
		if (key !== previousKey) {
			out.push(frame);
			previousKey = key;
		}
	}

	return out;
};

const frameBurstParts = (frames: Frame[]) => {
	const collapsed = collapseConsecutive(frames);
	const inApp = collapsed.filter((frame) => frame.in_app);
	const selected = (inApp.length > 0 ? inApp : collapsed).slice(0, FRAME_COUNT);

	return selected.map((frame) => {
		const loc = frame.original ?? frame.generated;
		const fn = normalizeFunction(frame.function ?? frame.original?.name);
		return `${loc.file}:${fn}:${loc.line ?? ''}:${loc.column ?? ''}`;
	});
};

export const computeBurstKey = (
	errorType: string,
	message: string,
	code: string | null | undefined,
	frames: Frame[],
	route?: string | null,
	method?: string | null,
): string => {
	const parts = frameBurstParts(frames);
	const codePart = code ?? '';
	return [
		errorType,
		codePart,
		method ?? '',
		route ?? '',
		parameterizeMessage(message),
		parts.join('\0'),
	].join('\0');
};
