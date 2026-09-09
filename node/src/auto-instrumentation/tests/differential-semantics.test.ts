import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { transformSync } from 'esbuild';
import { resetAutomaticExecutionRuntime } from '../../execution-recorder/automatic-runtime';
import {
	generatedAwaitPositionPrograms,
	generatedConciseAwaitPrograms,
	generatedDifferentialPrograms,
} from './differential-generate';
import { tracesMatch } from './differential-oracle';
import { DIFFERENTIAL_PROGRAMS } from './differential-programs';
import {
	observe,
	runDifferentialProgram,
	runDifferentialSuite,
	transformOrThrow,
} from './differential-run';
import { HISTORICAL_TRACES } from './differential-traces';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const minifyIfAvailable = (source: string): string | undefined => {
	try {
		const minified = transformSync(source, { minify: true, loader: 'js' }).code;
		return minified && minified !== source ? minified : undefined;
	} catch {
		return undefined;
	}
};

describe('differential semantic harness', () => {
	test('plain, instrumented, and recorded behavior match, and the state oracle holds', async () => {
		const failures = await runDifferentialSuite();
		expect(failures).toEqual([]);
	}, 30_000);

	test('minified copies of runnable programs stay equivalent', async () => {
		const failures: string[] = [];
		for (const program of [
			...DIFFERENTIAL_PROGRAMS,
			...generatedDifferentialPrograms(),
			...generatedAwaitPositionPrograms(),
			...generatedConciseAwaitPrograms(),
		]) {
			if (program.execute === false) continue;
			const minified = minifyIfAvailable(program.source);
			if (!minified) continue;
			try {
				const transformed = transformOrThrow(minified, `min-${program.fileName}`);
				const plain = await observe(minified, program.run);
				const instrumented = await observe(transformed.code, program.run);
				if (JSON.stringify(plain) !== JSON.stringify(instrumented)) {
					failures.push(
						`${program.id}: minify mismatch plain=${JSON.stringify(plain)} instrumented=${JSON.stringify(instrumented)}`,
					);
				}
			} catch (error) {
				failures.push(`${program.id}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		expect(failures).toEqual([]);
	}, 30_000);

	test('the curried-arrow argument oracle fails if args are swapped', async () => {
		const program = DIFFERENTIAL_PROGRAMS.find((item) => item.id === 'hist-curried-arrows');
		if (!program) throw new Error('missing hist-curried-arrows');
		expect(await runDifferentialProgram(program)).toBeUndefined();
		const expected = HISTORICAL_TRACES['hist-curried-arrows'];
		if (!expected) throw new Error('missing hist-curried-arrows trace');
		expect(
			tracesMatch(
				[
					{ name: 'run', parent: null, args: [], returned: 6 },
					{ name: 'add', parent: 'run', args: [4] },
					{ name: 'anonymous', parent: 'run', args: [2], returned: 6 },
				],
				expected,
			),
		).toMatch(/args/);
	});

	test('Node legacy ALS and AsyncContextFrame match the same suite', () => {
		const runner = resolve('node/src/auto-instrumentation/tests/differential-node-runner.ts');
		const outFile = join(mkdtempSync(join(tmpdir(), 'rasputin-diff-')), 'harness.mjs');
		const built = spawnSync('bun', ['build', runner, '--target=node', '--outfile', outFile], {
			encoding: 'utf8',
		});
		expect(built.status, built.stderr).toBe(0);
		for (const args of [[], ['--experimental-async-context-frame']]) {
			const result = spawnSync('node', [...args, outFile], {
				encoding: 'utf8',
				env: { ...process.env, RASPUTIN_SUPPRESS_ASYNC_CONTEXT_FRAME_WARNING: '1' },
			});
			if (result.status !== 0) {
				throw new Error(`node ${args.join(' ')} harness failed: ${result.stderr || result.stdout}`);
			}
			const marker = result.stdout.lastIndexOf('RASPUTIN_DIFF');
			expect(marker).toBeGreaterThanOrEqual(0);
			const payload = JSON.parse(result.stdout.slice(marker + 'RASPUTIN_DIFF'.length)) as {
				failures: string[];
			};
			expect(payload.failures, `node ${args.join(' ') || 'legacy-ALS'}`).toEqual([]);
		}
	}, 60_000);
});
