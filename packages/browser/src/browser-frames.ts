import { foldSyntheticFrames } from './stack/fold-synthetic-frames';
import { parseStack } from './stack/parse-stack';

export type BrowserFrame = {
	generated: { file: string; line?: number; column?: number };
	function?: string;
	in_app: boolean;
};

const stackOf = (error: unknown): string => {
	if (error instanceof Error && typeof error.stack === 'string') return error.stack;
	return '';
};

const isAppFrame = (file: string): boolean => {
	if (!file) return false;
	if (file === 'native' || file === '<anonymous>') return false;
	return !/node_modules|chrome-extension:|moz-extension:|safari-extension:|webkit-masked-url:|\/@rasputin-ai\/|rasputin-javascript-sdk\//i.test(
		file,
	);
};

export const framesFromError = (error: unknown): BrowserFrame[] => {
	const raw = foldSyntheticFrames(parseStack(stackOf(error)));
	return raw.map((frame) => ({
		generated: { file: frame.file, line: frame.line, column: frame.column },
		...(frame.function ? { function: frame.function } : {}),
		in_app: isAppFrame(frame.file),
	}));
};
