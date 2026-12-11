/** Reads and rewrites what esbuild built, whether it wrote the files itself or only returns them. */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { EsbuildResult } from './plugin-types';

export type BuildOutputs = {
	paths: string[];
	read(path: string): string;
	write(path: string, text: string): void;
};

export const outputsOf = (result: EsbuildResult, workingDirectory: string): BuildOutputs => {
	if (result.outputFiles) {
		const files = new Map(result.outputFiles.map((file) => [file.path, file]));

		return {
			paths: [...files.keys()],
			read: (path) => files.get(path)?.text ?? '',
			write: (path, text) => {
				const file = files.get(path);
				if (file) file.contents = Buffer.from(text);
			},
		};
	}

	const written = Object.keys(result.metafile?.outputs ?? {});

	return {
		paths: written.map((path) => resolve(workingDirectory, path)),
		read: (path) => readFileSync(path, 'utf8'),
		write: (path, text) => writeFileSync(path, text),
	};
};
