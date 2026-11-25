import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashInstrumentationManifest } from '@rasputin-ai/core';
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

describe('build-time compiled ESM instrumentation', () => {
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
		expect(result.manifest?.functions[0]).toMatchObject({
			name: 'fail',
			source: expect.objectContaining({
				packageRelativePath: expect.stringMatching(/orders\.ts$/),
			}),
		});
		expect(readFileSync(result.manifestPath, 'utf8')).toContain('"name": "fail"');
		const declaration = result.manifest?.functions[0]?.metricsDeclaration;
		expect(declaration?.runtime_id).toBe(result.manifest?.functions[0]?.functionId);
		expect(declaration?.logical_key).toMatch(/^[0-9a-f]{64}$/);
		expect(
			JSON.parse(readFileSync(result.manifestPath, 'utf8')).functions[0].metricsDeclaration,
		).toEqual(declaration);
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
