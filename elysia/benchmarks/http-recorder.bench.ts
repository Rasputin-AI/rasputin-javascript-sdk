import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

type Profile = 'baseline' | 'error-only';

type Traffic = { name: string; errorRate: number };

type ServerStats = {
	cpuUserUs: number;
	cpuSystemUs: number;
	peakRss: number;
	peakHeap: number;
	heapDelta: number;
	recorder: {
		errorSnapshots: number;
		successfulExecutionsDiscarded: number;
		truncatedEvents: number;
		repeatedCallsSuppressed: number;
		peakActiveEstimatedBytes: number;
		memoryPressureExecutions: number;
		valuesDroppedByMemoryBudget: number;
		eventsDroppedByMemoryBudget: number;
		partialErrorSnapshots: number;
	};
};

const smoke = Bun.argv.includes('--smoke');
const requests = Number(process.env.RASPUTIN_HTTP_BENCHMARK_REQUESTS) || (smoke ? 20 : 500);
const warmups = Number(process.env.RASPUTIN_HTTP_BENCHMARK_WARMUPS) || (smoke ? 3 : 50);
const repetitions = Number(process.env.RASPUTIN_HTTP_BENCHMARK_REPETITIONS) || (smoke ? 1 : 3);
const concurrencies = smoke ? [1, 10] : [1, 10, 100];
const profiles: Profile[] = ['baseline', 'error-only'];

const trafficProfiles: Traffic[] = smoke
	? [{ name: 'errors-1pct', errorRate: 0.01 }]
	: [
			{ name: 'success', errorRate: 0 },
			{ name: 'errors-1pct', errorRate: 0.01 },
			{ name: 'error-storm', errorRate: 1 },
		];

const outputRoot = resolve(
	process.env.RASPUTIN_BENCHMARK_OUTPUT ??
		join(import.meta.dir, '..', '.rasputin', 'http-benchmarks', `${Date.now()}-${process.pid}`),
);

const preloadPath = join(import.meta.dir, 'fixture', 'preload.ts');
const serverPath = join(import.meta.dir, 'fixture', 'server.ts');

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const percentile = (input: number[], percent: number) => {
	const sorted = [...input].sort((left, right) => left - right);

	return sorted[Math.min(sorted.length - 1, Math.ceil((percent / 100) * sorted.length) - 1)] ?? 0;
};

const rounded = (value: number) => Number(value.toFixed(2));

const shouldFail = (iteration: number, rate: number) =>
	rate >= 1 || (rate > 0 && iteration % Math.max(1, Math.round(1 / rate)) === 0);

const waitForServer = async (origin: string) => {
	const deadline = Date.now() + 15_000;

	while (Date.now() < deadline) {
		try {
			if ((await fetch(`${origin}/status`)).ok) return;
		} catch {
			// Process is still starting.
		}
		await sleep(50);
	}

	throw new Error(`HTTP benchmark server did not start at ${origin}.`);
};

const stopServer = async (server: ReturnType<typeof Bun.spawn>) => {
	if (server.exitCode === null) server.kill();
	await server.exited;
};

const runScenario = async (
	profile: Profile,
	traffic: Traffic,
	concurrency: number,
	repetition: number,
	port: number,
) => {
	const server = Bun.spawn([process.execPath, '--preload', preloadPath, serverPath], {
		stdout: 'ignore',
		stderr: 'inherit',
		env: {
			...process.env,
			RASPUTIN_HTTP_BENCHMARK_PORT: String(port),
			RASPUTIN_HTTP_BENCHMARK_RECORDER: profile === 'error-only' ? 'enabled' : 'disabled',
		},
	});

	const origin = `http://127.0.0.1:${port}`;

	const invoke = async (iteration: number, fail: boolean) => {
		const startedAt = performance.now();

		const response = await fetch(
			`${origin}/benchmark?iteration=${iteration}&fail=${fail ? '1' : '0'}`,
			{ headers: { 'cache-control': 'no-store' } },
		);

		await response.arrayBuffer();
		if (fail ? response.status < 500 : !response.ok) {
			throw new Error(`Unexpected HTTP ${response.status} for fail=${fail}.`);
		}

		return (performance.now() - startedAt) * 1_000;
	};

	try {
		await waitForServer(origin);

		for (let index = 1; index <= warmups; index++) {
			await invoke(-index, false);
		}

		await fetch(`${origin}/__benchmark/reset`, { method: 'POST' });

		const latenciesUs: number[] = [];
		let next = 0;
		const startedAt = performance.now();

		await Promise.all(
			Array.from({ length: concurrency }, async () => {
				while (next < requests) {
					const iteration = next++;
					latenciesUs.push(await invoke(iteration, shouldFail(iteration, traffic.errorRate)));
				}
			}),
		);

		const elapsedMs = performance.now() - startedAt;

		const statsResponse = await fetch(`${origin}/__benchmark/stats`);
		const stats = (await statsResponse.json()) as ServerStats;

		return {
			profile,
			traffic: traffic.name,
			concurrency,
			repetition,
			p50Us: rounded(percentile(latenciesUs, 50)),
			p95Us: rounded(percentile(latenciesUs, 95)),
			p99Us: rounded(percentile(latenciesUs, 99)),
			rps: rounded(requests / (elapsedMs / 1_000)),
			cpuUsPerRequest: rounded((stats.cpuUserUs + stats.cpuSystemUs) / requests),
			peakRssMb: rounded(stats.peakRss / 1024 / 1024),
			peakHeapMb: rounded(stats.peakHeap / 1024 / 1024),
			heapDeltaKb: rounded(stats.heapDelta / 1024),
			errorSnapshots: stats.recorder.errorSnapshots,
			successfulExecutionsDiscarded: stats.recorder.successfulExecutionsDiscarded,
			truncatedEvents: stats.recorder.truncatedEvents,
			peakRecorderBytes: stats.recorder.peakActiveEstimatedBytes,
			memoryPressureExecutions: stats.recorder.memoryPressureExecutions,
			valuesDroppedByMemoryBudget: stats.recorder.valuesDroppedByMemoryBudget,
			eventsDroppedByMemoryBudget: stats.recorder.eventsDroppedByMemoryBudget,
			partialErrorSnapshots: stats.recorder.partialErrorSnapshots,
		};
	} finally {
		await stopServer(server);
	}
};

const results: Awaited<ReturnType<typeof runScenario>>[] = [];
let scenario = 0;

for (let repetition = 1; repetition <= repetitions; repetition++) {
	for (const traffic of trafficProfiles) {
		for (const concurrency of concurrencies) {
			const order = repetition % 2 === 0 ? [...profiles].reverse() : profiles;

			for (const profile of order) {
				console.log(
					`${traffic.name} / ${profile} / c${concurrency} / ${repetition}/${repetitions}`,
				);

				results.push(
					await runScenario(profile, traffic, concurrency, repetition, 4100 + scenario++),
				);
			}
		}
	}
}

console.table(results);

await mkdir(outputRoot, { recursive: true });

const resultPath = join(outputRoot, 'http-recorder-results.json');

await writeFile(
	resultPath,
	JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2),
);

console.log(`Detailed HTTP recorder benchmark results: ${resultPath}`);
