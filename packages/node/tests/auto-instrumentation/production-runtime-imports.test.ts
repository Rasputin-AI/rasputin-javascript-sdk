import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const srcRoot = resolve(fileURLToPath(new URL('../../src', import.meta.url)));
const relativeImport = /(?:^|\n)(?:import|export)\s+(?!type\b)[^'"\n]*['"](\.[^'"]+)['"]/g;

const walkValueImports = (entry: string, seen = new Set<string>()): string[] => {
	const absolute = resolve(entry);
	if (seen.has(absolute)) return [...seen];
	seen.add(absolute);
	const source = readFileSync(absolute, 'utf8');
	for (const match of source.matchAll(relativeImport)) {
		const specifier = match[1];
		if (!specifier) continue;
		const base = specifier.endsWith('.ts')
			? join(dirname(absolute), specifier)
			: join(dirname(absolute), `${specifier.replace(/\.js$/, '')}.ts`);
		const resolved = existsSync(base)
			? base
			: join(dirname(base), basename(base, '.ts'), 'index.ts');
		walkValueImports(resolved, seen);
	}
	return [...seen];
};

describe('production runtime import graph', () => {
	test('does not import TypeScript or the source transformer', () => {
		const files = walkValueImports(join(srcRoot, 'index.ts'));
		expect(files.some((file) => file.endsWith('transform-source.ts'))).toBeFalse();
		expect(files.some((file) => file.endsWith('collect-instrumentation-delta.ts'))).toBeFalse();
		expect(files.some((file) => file.endsWith('instrument-compiled-esm.ts'))).toBeFalse();
		expect(
			files.some((file) => readFileSync(file, 'utf8').includes("from 'typescript'")),
		).toBeFalse();
	});
});
