/** Intermediate frame from a raw Error.stack string — before source maps / in_app. */
export type RawFrame = {
	file: string;
	function?: string;
	line?: number;
	column?: number;
};
