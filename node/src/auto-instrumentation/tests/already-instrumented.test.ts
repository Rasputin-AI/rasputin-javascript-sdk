import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSourceForInstrumentation } from '../bun-plugin';
import { instrumentCompiledDirectory } from '../instrument-compiled-esm';
import {
	recordInstrumentationManifestDelta,
	resetInstrumentationManifestRegistry,
	snapshotInstrumentationManifest,
} from '../instrumentation-manifest-registry';
import {
	RASPUTIN_INSTRUMENTATION_PREAMBLE,
	sourceIsRasputinInstrumented,
	transformSource,
} from '../transform-source';

afterEach(() => {
	resetInstrumentationManifestRegistry();
});

let nodeHook: string | undefined;

const nodeHookPath = async (): Promise<string> => {
	if (nodeHook) return nodeHook;
	const built = await Bun.build({
		entrypoints: [resolve('node/src/auto-instrumentation/tests/already-instrumented-node-hook.ts')],
		target: 'node',
		format: 'esm',
	});
	const artifact = built.outputs[0];
	if (!built.success || !artifact) {
		throw new Error(built.logs.map((log) => String(log)).join('\n') || 'node hook build failed');
	}
	const outfile = join(tmpdir(), `rasputin-already-hook-${process.pid}.mjs`);
	await Bun.write(outfile, artifact);
	nodeHook = outfile;
	return outfile;
};

afterAll(async () => {
	if (!nodeHook) return;
	try {
		await Bun.file(nodeHook).unlink();
	} catch {
		// Temp hook leftover is harmless.
	}
});

const runNodeAlreadyInstrumented = async (directory: string) => {
	const child = spawn(
		'node',
		['--import', pathToFileURL(await nodeHookPath()).href, join(directory, 'main.mjs')],
		{
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {
				...process.env,
				RASPUTIN_TRANSFORM_CACHE: '0',
			},
		},
	);
	return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolvePromise) => {
		let stdout = '';
		let stderr = '';
		child.stdout?.on('data', (chunk) => {
			stdout += String(chunk);
		});
		child.stderr?.on('data', (chunk) => {
			stderr += String(chunk);
		});
		child.on('exit', (code) => resolvePromise({ stdout, stderr, code }));
	});
};

const source = `
export function add(left, right) {
  return left + right;
}
`;

describe('already-instrumented source is not wrapped again', () => {
	test('transformSource recognizes the preamble and skips a second rewrite', () => {
		const first = transformSource(source, {
			filePath: resolve('node/src/auto-instrumentation/tests/fixtures/already.ts'),
		});
		expect(first).toBeDefined();
		expect(sourceIsRasputinInstrumented(first?.code ?? '')).toBe(true);
		expect(first?.code).toContain(RASPUTIN_INSTRUMENTATION_PREAMBLE);
		const second = transformSource(first?.code ?? '', {
			filePath: resolve('node/src/auto-instrumentation/tests/fixtures/already.ts'),
		});
		expect(second?.delta.alreadyInstrumented).toBe(true);
		expect(second?.code).toBe(first?.code);
		expect(second?.code.split('__rasputinRun__').length).toBe(
			first?.code.split('__rasputinRun__').length,
		);
	});

	test('transforming the same original source twice still produces one instrumentation layer each', () => {
		const filePath = resolve('node/src/auto-instrumentation/tests/fixtures/already-once.ts');
		const first = transformSource(source, { filePath });
		const second = transformSource(source, { filePath });
		expect((first?.code.match(/rasputin\.instrumented\.v3/g) ?? []).length).toBe(1);
		expect((second?.code.match(/rasputin\.instrumented\.v3/g) ?? []).length).toBe(1);
	});

	test('recording an already-instrumented delta does not duplicate manifest functions', () => {
		const filePath = resolve('node/src/auto-instrumentation/tests/fixtures/already-manifest.ts');
		const first = transformSource(source, { filePath });
		if (!first) throw new Error('transform failed');
		recordInstrumentationManifestDelta(filePath, first.delta);
		const second = transformSource(first.code, { filePath });
		if (!second) throw new Error('second transform failed');
		recordInstrumentationManifestDelta(filePath, second.delta);
		const manifest = snapshotInstrumentationManifest();
		expect(manifest?.functions.filter((fn) => fn.name === 'add')).toHaveLength(1);
	});

	test('build-time instrumentation skips files that already have the preamble', () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-already-'));
		try {
			const first = transformSource(source, {
				filePath: join(directory, 'add.js'),
			});
			if (!first) throw new Error('transform failed');
			writeFileSync(join(directory, 'add.js'), first.code);
			const result = instrumentCompiledDirectory({ inputDir: directory, outputDir: directory });
			expect(result.transformedFiles).toEqual([]);
			expect(readFileSync(join(directory, 'add.js'), 'utf8')).toBe(first.code);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Bun load-time adapter leaves already-instrumented source unchanged', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-bun-already-'));
		try {
			const first = transformSource(source, {
				filePath: join(directory, 'add.ts'),
			});
			if (!first) throw new Error('transform failed');
			const filePath = join(directory, 'add.ts');
			writeFileSync(filePath, first.code);
			const loaded = await loadSourceForInstrumentation(filePath);
			expect(loaded.contents).toBe(first.code);
			expect(sourceIsRasputinInstrumented(loaded.contents)).toBe(true);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Node load-time hooks leave already-instrumented source unchanged', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'rasputin-node-already-'));
		try {
			const alreadyPath = join(directory, 'already.mjs');
			const first = transformSource(source, { filePath: alreadyPath });
			if (!first) throw new Error('transform failed');
			writeFileSync(alreadyPath, first.code);
			writeFileSync(join(directory, 'raw.mjs'), source);
			writeFileSync(
				join(directory, 'main.mjs'),
				`import { add as already } from './already.mjs';
import { add as raw } from './raw.mjs';
const runs = (fn) => (Function.prototype.toString.call(fn).match(/__rasputinRun__/g) ?? []).length;
process.stdout.write(JSON.stringify({
  already: { value: already(2, 3), runs: runs(already) },
  raw: { value: raw(2, 3), runs: runs(raw) },
}));
`,
			);
			const { stdout, code } = await runNodeAlreadyInstrumented(directory);
			expect(code).toBe(0);
			expect(JSON.parse(stdout)).toEqual({
				already: { value: 5, runs: 1 },
				raw: { value: 5, runs: 1 },
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
