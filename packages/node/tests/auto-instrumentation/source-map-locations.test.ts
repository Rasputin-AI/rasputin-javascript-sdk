import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { createSourceMapLocationMapper } from '../../src/auto-instrumentation/source-map-locations';

describe('compiled source locations', () => {
	test('maps emitted JavaScript functions back to their TypeScript file', () => {
		const repoRoot = resolve('source-map-location-app');
		const generatedPath = join(repoRoot, 'dist/orders.js');
		const source = `const prefix = 'order';\nexport function loadOrder(id: string) {\n  return prefix + ':' + id;\n}`;
		const output = ts.transpileModule(source, {
			fileName: 'orders.ts',
			compilerOptions: {
				target: ts.ScriptTarget.ES2022,
				module: ts.ModuleKind.ESNext,
				inlineSourceMap: true,
				inlineSources: true,
				sourceRoot: '../src',
			},
		});
		const generatedLines = output.outputText.split('\n');
		const lineIndex = generatedLines.findIndex((line) => line.includes('function loadOrder'));
		const column = generatedLines[lineIndex]?.indexOf('function') ?? -1;
		const mapper = createSourceMapLocationMapper(generatedPath, output.outputText);

		expect(mapper).toBeDefined();
		expect(mapper?.({ filePath: generatedPath, line: lineIndex + 1, column: column + 1 })).toEqual({
			filePath: join(repoRoot, 'src/orders.ts'),
			line: 2,
			column: 7,
		});
	});
});
