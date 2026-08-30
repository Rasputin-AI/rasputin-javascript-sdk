import { expect } from 'bun:test';

type StackFrame = {
	filename: string;
	function?: string;
	lineno?: number;
	in_app: boolean;
};

export const assertFrameHygiene = (frames: StackFrame[]) => {
	const isAbsolute = (file: string) => file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file);

	for (const frame of frames) {
		expect(isAbsolute(frame.filename)).toBe(false);
		expect(frame.filename.includes('..')).toBe(false);
		if (frame.in_app) {
			expect(frame.filename.includes('node_modules')).toBe(false);
		}
	}
};

export const assertVendorFramesNotInApp = (frames: StackFrame[]) => {
	const vendor = frames.filter(
		(frame) => frame.filename.includes('node_modules') || frame.filename.includes('@rasputin-ai/'),
	);
	for (const frame of vendor) {
		expect(frame.in_app).toBe(false);
	}
};

export const countSourceMapWarnings = (stderr: string) =>
	(stderr.match(/Could not resolve source maps/gi) ?? []).length;

export const countPartialResolutionWarnings = (stderr: string) =>
	(stderr.match(/normalized to the repo root/gi) ?? []).length;
