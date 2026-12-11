import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashInstrumentationManifest, resolveSourceMaps } from '@rasputin-ai/core';
import ts from 'typescript';
import { instrumentCompiledDirectory } from '../../src/auto-instrumentation/instrument-compiled-esm';
import { resetInstrumentationManifestRegistry } from '../../src/auto-instrumentation/instrumentation-manifest-registry';
import { installAutomaticExecutionRuntime } from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/index';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetInstrumentationManifestRegistry();
});

// Blank lines and a type make the compiled line numbers differ from the source ones.
const chargeSource = `type Order = {
	id: string;
};

export function charge(order: Order) {
	if (!order.id) {
		throw new Error('missing id');
	}
}
`;

const compileWithTsc = (options: ts.CompilerOptions) => {
	const root = mkdtempSync(join(tmpdir(), 'rasputin-instrument-maps-'));
	mkdirSync(join(root, 'src'));
	writeFileSync(join(root, 'package.json'), '{ "name": "build-time-app", "type": "module" }');
	writeFileSync(join(root, 'src/charge.ts'), chargeSource);

	const program = ts.createProgram([join(root, 'src/charge.ts')], {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		rootDir: join(root, 'src'),
		outDir: join(root, 'dist'),
		types: [],
		...options,
	});
	program.emit();

	return join(root, 'dist');
};

describe('build-time compiled ESM instrumentation', () => {
	test.each([
		['a separate source map', { sourceMap: true }],
		['an inline source map', { inlineSourceMap: true }],
	])('points error stacks at the TypeScript line with %s', async (_name, options) => {
		const distDir = compileWithTsc(options);
		const compiled = join(distDir, 'charge.js');

		instrumentCompiledDirectory({ inputDir: distDir });

		const lines = readFileSync(compiled, 'utf8').split('\n');
		const index = lines.findIndex((line) => line.includes("Error('missing id')"));
		const column = (lines[index]?.indexOf('new Error') ?? 0) + 1;
		const { frames } = await resolveSourceMaps([{ file: compiled, line: index + 1, column }]);

		expect(frames[0]?.original?.file).toEndWith('charge.ts');
		expect(frames[0]?.original?.line).toBe(7);
	});

	test('transforms compiled JavaScript with source maps and does not need TypeScript at runtime', async () => {
		const root = mkdtempSync(join(tmpdir(), 'rasputin-instrument-'));
		const srcDir = join(root, 'src');
		const distDir = join(root, 'dist');
		mkdirSync(srcDir);
		mkdirSync(distDir);
		writeFileSync(
			join(root, 'package.json'),
			`${JSON.stringify({ name: 'build-time-app', type: 'module' }, null, '\t')}\n`,
		);
		const source = `export function fail(id: string) {\n\tthrow new Error(id);\n}\n`;
		writeFileSync(join(srcDir, 'orders.ts'), source);
		const emitted = ts.transpileModule(source, {
			fileName: join(srcDir, 'orders.ts'),
			compilerOptions: {
				target: ts.ScriptTarget.ES2022,
				module: ts.ModuleKind.ESNext,
				sourceMap: true,
				inlineSourceMap: true,
				inlineSources: true,
			},
		});
		writeFileSync(join(distDir, 'orders.js'), emitted.outputText);

		const result = instrumentCompiledDirectory({ inputDir: distDir });
		expect(result.transformedFiles).toHaveLength(1);
		expect(result.manifest?.sources[0]).toMatchObject({
			packageRelativePath: expect.stringMatching(/orders\.ts$/),
		});
		expect(readFileSync(result.manifestPath, 'utf8')).toContain('packageRelativePath');
		expect(JSON.parse(readFileSync(result.manifestPath, 'utf8')).sources).toEqual(
			result.manifest?.sources,
		);
		expect(readFileSync(result.manifestPath.replace(/\.json$/, '.hash'), 'utf8').trim()).toBe(
			hashInstrumentationManifest(result.manifest!),
		);

		const transformed = readFileSync(join(distDir, 'orders.js'), 'utf8');
		expect(transformed).toContain('__rasputinPlans__');
		expect(transformed).toContain('__rasputinRegisterFunctionMetricDeclarations');
		expect(transformed).not.toContain('__RASPUTIN_FUNCTION_METRICS_BUILD_KEY__');
		expect(transformed).not.toContain('typescript');

		const moduleUrl = pathToFileURL(join(distDir, 'orders.js')).href;
		const loaded = (await import(moduleUrl)) as { fail: (id: string) => never };
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom', name: 'build-time' }, () => loaded.fail('ord_1'));
		} catch (error) {
			thrown = error;
		}
		uninstall();

		const state = errorState(execution, thrown);
		expect(state?.functions[0]).toMatchObject({
			name: 'fail',
			source: expect.objectContaining({
				packageRelativePath: expect.stringMatching(/orders\.ts$/),
			}),
		});
		expect(state?.events[0]).toMatchObject({
			type: 'function_enter',
			args: ['ord_1'],
		});
	});
});
