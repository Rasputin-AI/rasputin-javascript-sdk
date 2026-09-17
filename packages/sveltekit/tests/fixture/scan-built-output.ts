import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const walkFiles = (root: string): string[] => {
	const found: string[] = [];
	const visit = (directory: string) => {
		for (const entry of readdirSync(directory)) {
			const path = join(directory, entry);
			if (statSync(path).isDirectory()) {
				visit(path);
				continue;
			}
			found.push(path);
		}
	};
	visit(root);
	return found;
};

export const readTreeText = (root: string): { path: string; text: string }[] => {
	try {
		return walkFiles(root).map((path) => ({ path, text: readFileSync(path, 'utf8') }));
	} catch {
		return [];
	}
};

export const forbiddenHits = (
	files: { path: string; text: string }[],
	needles: string[],
): string[] => {
	const hits: string[] = [];
	for (const file of files) {
		for (const needle of needles) {
			if (file.text.includes(needle)) hits.push(`${file.path} contains ${needle}`);
		}
	}
	return hits;
};
