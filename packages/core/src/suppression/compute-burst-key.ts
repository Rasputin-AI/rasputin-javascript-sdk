import type { Frame } from '../normalize-frames/normalize-frames';
import { identityNeedsMessageTemplate } from './identity-needs-message-template';
import { parameterizeMessage } from './parameterize-message';

// ⚠️ FINGERPRINT IDENTITY LOCKSTEP — must match server exactly.
// Server: apps/api/src/routes/ingest/lib/fingerprint/fingerprint-error.ts
//        + extract-frames-for-fingerprint.ts (FRAME_COUNT, normalizeFunction)
// Drift merges distinct groups into one burst bucket. Suppressed counts then
// ride the first error's wire fingerprint; createIfMissing: false drops them.
// Recipe: type + code + top 4 in-app (else vendor) as `path:normalizeFunction(fn)`
// (no line/column). Collapse consecutive path#function dupes first.
// Parameterize message only for generic Error with no code, or when no frames.
// Burst runs this on capture-time frames (pre-maps). Server hashes the same
// recipe on flush-time mapped wire frames — those two payloads must match.
const FRAME_COUNT = 4;

const preferredFile = (frame: Frame) => (frame.original ?? frame.generated).file;

// Keep byte-identical to server extract-frames-for-fingerprint.normalizeFunction.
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
		const file = preferredFile(frame);
		const fn = normalizeFunction(frame.function ?? frame.original?.name);
		return `${file}:${fn}`;
	});
};

export const computeBurstKey = (
	errorType: string,
	message: string,
	code: string | null | undefined,
	frames: Frame[],
): string => {
	const parts = frameBurstParts(frames);
	const codePart = code ?? '';
	let key = `${errorType}\0${codePart}\0${parts.join('\0')}`;

	if (parts.length === 0 || identityNeedsMessageTemplate(errorType, code)) {
		key += `\0${parameterizeMessage(message)}`;
	}

	return key;
};
