import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildNodeProbe } from '../../../../scripts/build-node-probe';
import type { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';

type Stats = ReturnType<ReturnType<typeof createExecutionRecorder>['getStats']>;
type ProbeResult = {
	nestedExecution: { kind: string; name: string };
	nestedInlineWallTimeMs: number;
	beforeConcurrent: Stats;
	afterConcurrent: Stats;
	outsideResult: number;
	outsideStats: Stats;
};

describe('execution recorder phase timing at process startup', () => {
	const probe = fileURLToPath(new URL('./phase-timing-probe.ts', import.meta.url));
	const nodeProbe = join(tmpdir(), `rasputin-phase-timing-probe-${process.pid}.mjs`);
	beforeAll(() => {
		buildNodeProbe(probe, nodeProbe);
	});
	afterAll(async () => {
		await Bun.file(nodeProbe).unlink();
	});

	for (const runtime of ['bun', 'node'] as const) {
		for (const enabled of [false, true]) {
			test(`${runtime}: accumulates inline timing only when enabled before import (${enabled})`, () => {
				const env = { ...process.env };
				delete env.RASPUTIN_RECORDER_PHASE_TIMING;
				if (enabled) env.RASPUTIN_RECORDER_PHASE_TIMING = '1';
				const result = spawnSync(
					runtime === 'bun' ? process.execPath : 'node',
					[runtime === 'bun' ? probe : nodeProbe],
					{ env, encoding: 'utf8', timeout: 15_000 },
				);
				if (result.error || result.status !== 0) {
					throw new Error(
						`${runtime} timing probe failed: ${result.error?.message || result.stderr || result.stdout}`,
					);
				}
				const parsed = JSON.parse(result.stdout) as ProbeResult;
				const { beforeConcurrent, afterConcurrent } = parsed;
				expect(parsed.nestedExecution).toEqual({ kind: 'job', name: 'checkout' });
				expect(Number.isFinite(parsed.nestedInlineWallTimeMs)).toBeTrue();
				expect(beforeConcurrent.measuredExecutions).toBe(2);
				expect(afterConcurrent.measuredExecutions).toBe(4);
				if (enabled) {
					expect(parsed.nestedInlineWallTimeMs).toBeGreaterThan(0);
					expect(beforeConcurrent.totalInlineWallTimeMs).toBeGreaterThan(0);
					expect(beforeConcurrent.maxInlineWallTimeMs).toBeGreaterThan(0);
					expect(beforeConcurrent.maxInlineWallTimeMs).toBeLessThanOrEqual(
						beforeConcurrent.totalInlineWallTimeMs,
					);
					expect(afterConcurrent.totalInlineWallTimeMs).toBeGreaterThan(
						beforeConcurrent.totalInlineWallTimeMs,
					);
					expect(afterConcurrent.maxInlineWallTimeMs).toBeGreaterThanOrEqual(
						beforeConcurrent.maxInlineWallTimeMs,
					);
				} else {
					expect(parsed.nestedInlineWallTimeMs).toBe(0);
					for (const stats of [beforeConcurrent, afterConcurrent]) {
						expect(stats.totalInlineWallTimeMs).toBe(0);
						expect(stats.maxInlineWallTimeMs).toBe(0);
					}
				}
				expect(parsed.outsideResult).toBe(3);
				expect(parsed.outsideStats).toMatchObject({
					measuredExecutions: 0,
					totalInlineWallTimeMs: 0,
					maxInlineWallTimeMs: 0,
				});
			});
		}
	}
});
