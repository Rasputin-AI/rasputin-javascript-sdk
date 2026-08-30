import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
	createExecutionRecorder,
	type ExecutionState,
	type RasputinExecution,
} from '../src/execution-recorder';

type Profile = 'baseline' | 'error-only';
type Workload =
	| 'fast'
	| 'function-heavy'
	| 'large-values'
	| 'deep-500'
	| 'wide-repeated'
	| 'unique-calls'
	| 'pathological-values'
	| 'async-concurrent';
type Traffic = { name: string; errorRate: number };

const mode = Bun.argv.includes('--soak')
	? 'soak'
	: Bun.argv.includes('--stress')
		? 'stress'
		: Bun.argv.includes('--smoke')
			? 'smoke'
			: 'standard';
const numberFromEnv = (name: string, fallback: number) => {
	const parsed = Number(process.env[name]);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const integerListFromEnv = (name: string, fallback: number[]) => {
	const configured = process.env[name];
	if (!configured) return fallback;
	const parsed = configured
		.split(',')
		.map(Number)
		.filter((value) => Number.isInteger(value) && value > 0);
	return parsed.length ? parsed : fallback;
};
const standardRequests = numberFromEnv(
	'RASPUTIN_ERROR_BENCHMARK_REQUESTS',
	mode === 'smoke' ? 20 : 300,
);
const warmups = Math.floor(numberFromEnv('RASPUTIN_BENCHMARK_WARMUPS', mode === 'smoke' ? 3 : 30));
const repetitions = Math.floor(
	numberFromEnv('RASPUTIN_BENCHMARK_REPETITIONS', mode === 'smoke' ? 1 : mode === 'stress' ? 3 : 5),
);
const concurrencies = integerListFromEnv(
	'RASPUTIN_ERROR_BENCHMARK_CONCURRENCIES',
	mode === 'stress' ? [1, 10, 100] : [1, 10],
);
const profiles: Profile[] = ['baseline', 'error-only'];
const defaultTrafficProfiles: Traffic[] =
	mode === 'smoke'
		? [
				{ name: 'success', errorRate: 0 },
				{ name: 'error-storm', errorRate: 1 },
			]
		: [
				{ name: 'success', errorRate: 0 },
				{ name: 'errors-0.1pct', errorRate: 0.001 },
				{ name: 'errors-1pct', errorRate: 0.01 },
				{ name: 'error-storm', errorRate: 1 },
			];
const trafficProfiles: Traffic[] = process.env.RASPUTIN_BENCHMARK_ERROR_RATES
	? process.env.RASPUTIN_BENCHMARK_ERROR_RATES.split(',')
			.map(Number)
			.filter((rate) => Number.isFinite(rate) && rate >= 0 && rate <= 1)
			.map((errorRate) => ({
				name: errorRate === 0 ? 'success' : `errors-${errorRate * 100}pct`,
				errorRate,
			}))
	: defaultTrafficProfiles;
const stressWorkloads: Workload[] = [
	'deep-500',
	'wide-repeated',
	'unique-calls',
	'pathological-values',
	'async-concurrent',
];
const defaultWorkloads: Workload[] =
	mode === 'stress' || mode === 'smoke'
		? mode === 'smoke'
			? ['fast', ...stressWorkloads]
			: stressWorkloads
		: ['fast', 'function-heavy', 'large-values'];
const validWorkloads = new Set<Workload>([
	'fast',
	'function-heavy',
	'large-values',
	...stressWorkloads,
]);
const configuredWorkloads = process.env.RASPUTIN_BENCHMARK_WORKLOADS?.split(',').filter(
	(workload): workload is Workload => validWorkloads.has(workload as Workload),
);
const workloads = configuredWorkloads?.length ? configuredWorkloads : defaultWorkloads;
const requestsFor = (workload: Workload) => {
	if (mode !== 'stress') return standardRequests;
	if (workload === 'wide-repeated') return numberFromEnv('RASPUTIN_STRESS_WIDE_REQUESTS', 20);
	if (workload === 'deep-500' || workload === 'unique-calls' || workload === 'async-concurrent') {
		return numberFromEnv('RASPUTIN_STRESS_STRUCTURAL_REQUESTS', 50);
	}
	return numberFromEnv('RASPUTIN_STRESS_REQUESTS', 100);
};
const wideCalls = Math.floor(
	numberFromEnv('RASPUTIN_STRESS_WIDE_CALLS', mode === 'smoke' ? 100 : 100_000),
);
const uniqueCalls = Math.floor(
	numberFromEnv('RASPUTIN_STRESS_UNIQUE_CALLS', mode === 'smoke' ? 20 : 1_000),
);
const asyncBranches = Math.floor(
	numberFromEnv('RASPUTIN_STRESS_ASYNC_BRANCHES', mode === 'smoke' ? 20 : 500),
);
const outputRoot = resolve(
	process.env.RASPUTIN_BENCHMARK_OUTPUT ??
		join(import.meta.dir, '..', '.rasputin', 'benchmarks', `${Date.now()}-${process.pid}`),
);

const largeValues = Array.from({ length: 1_001 }, (_, index) => ({
	id: `value-${index}`,
	index,
	secret: 'must-be-redacted',
	metadata: { tags: ['runtime', 'benchmark'] },
}));
const pathologicalValue = (() => {
	const value: Record<string, unknown> = {
		hugeString: 'x'.repeat(1_000_000),
		buffer: Buffer.alloc(1_000_000, 7),
		map: new Map(Array.from({ length: 1_000 }, (_, index) => [`key-${index}`, { index }])),
		set: new Set(Array.from({ length: 1_000 }, (_, index) => `value-${index}`)),
	};
	Object.defineProperty(value, 'throwingGetter', {
		enumerable: true,
		get: () => {
			throw new Error('the recorder must not invoke getters');
		},
	});
	value.self = value;
	return new Proxy(value, {
		getOwnPropertyDescriptor: (target, key) => Reflect.getOwnPropertyDescriptor(target, key),
	});
})();

const percentile = (input: number[], percent: number) => {
	const sorted = [...input].sort((left, right) => left - right);
	return sorted[Math.min(sorted.length - 1, Math.ceil((percent / 100) * sorted.length) - 1)] ?? 0;
};
const median = (input: number[]) => percentile(input, 50);
const rounded = (value: number) => Number(value.toFixed(2));
const memory = () => process.memoryUsage();
const collectGarbage = () => {
	try {
		Bun.gc(true);
	} catch {
		// GC exposure varies by runtime; RSS and heap peaks are still reported.
	}
};
const shouldFail = (iteration: number, errorRate: number) => {
	if (errorRate <= 0) return false;
	if (errorRate >= 1) return true;
	return iteration % Math.max(1, Math.round(1 / errorRate)) === 0;
};

const assertCompleteCallTree = (state: ExecutionState) => {
	const enters = new Set(
		state.events.filter((event) => event.type === 'function_enter').map((event) => event.callId),
	);
	for (const event of state.events) {
		if (
			(event.type === 'function_exit' || event.type === 'function_throw') &&
			!enters.has(event.callId)
		) {
			throw new Error(`Orphan ${event.type} for call ${event.callId}.`);
		}
		if (
			(event.type === 'function_enter' || event.type === 'function_calls_suppressed') &&
			event.parentCallId !== undefined &&
			!enters.has(event.parentCallId)
		) {
			throw new Error(`Missing parent ${event.parentCallId}.`);
		}
	}
};

const buildWorkload = (execution: RasputinExecution, workload: Workload) => {
	const trace = <TArgs extends unknown[], TResult>(
		functionId: string,
		fn: (...args: TArgs) => TResult,
	) => execution.trace(functionId, fn);
	const throwIfRequested = (fail: boolean, iteration: number) => {
		if (fail) throw new Error(`benchmark failure ${iteration}`);
		return iteration;
	};

	if (workload === 'deep-500') {
		let invoke = (iteration: number, fail: boolean): number => throwIfRequested(fail, iteration);
		for (let depth = 499; depth >= 0; depth--) {
			const child = invoke;
			invoke = trace(`benchmark:deep:${depth}`, (iteration, fail) => child(iteration, fail));
		}
		return invoke;
	}

	if (workload === 'unique-calls') {
		const calls = Array.from({ length: uniqueCalls }, (_, index) =>
			trace(`benchmark:unique:${index}`, (value: number) => value + 1),
		);
		return trace('benchmark:uniqueRoot', (iteration: number, fail: boolean) => {
			let value = iteration;
			for (const call of calls) value = call(value);
			return throwIfRequested(fail, value);
		});
	}

	if (workload === 'async-concurrent') {
		const branch = trace('benchmark:asyncBranch', async (value: number) => {
			await Promise.resolve();
			return value + 1;
		});
		return trace('benchmark:asyncRoot', async (iteration: number, fail: boolean) => {
			await Promise.all(
				Array.from({ length: asyncBranches }, (_, index) => branch(iteration + index)),
			);
			return throwIfRequested(fail, iteration);
		});
	}

	const leaf = trace('benchmark:leaf', (value: number) => value + 1);
	const largeValue = trace('benchmark:largeValue', () => largeValues);
	const pathological = trace('benchmark:pathologicalValue', () => pathologicalValue);
	return trace(`benchmark:${workload}:root`, async (iteration: number, fail: boolean) => {
		await Promise.resolve();
		let value = iteration;
		if (workload === 'fast') value = leaf(value);
		if (workload === 'function-heavy') {
			for (let index = 0; index < 100; index++) value = leaf(value);
		}
		if (workload === 'wide-repeated') {
			for (let index = 0; index < wideCalls; index++) value = leaf(value);
		}
		if (workload === 'large-values') largeValue();
		if (workload === 'pathological-values') pathological();
		return throwIfRequested(fail, value);
	});
};

const createInvocation = (profile: Profile, workload: Workload) => {
	const execution = createExecutionRecorder({ enabled: profile === 'error-only' });
	const workloadFunction = buildWorkload(execution, workload);
	return {
		execution,
		invoke: async (iteration: number, fail: boolean): Promise<ExecutionState | undefined> => {
			try {
				await execution.run({ kind: 'custom', name: workload }, () =>
					workloadFunction(iteration, fail),
				);
			} catch (error) {
				return execution.getErrorState(error);
			}
			return undefined;
		},
	};
};

const runScenario = async (
	profile: Profile,
	workload: Workload,
	traffic: Traffic,
	concurrency: number,
	repetition: number,
	requests: number,
	latencySampleEvery = 1,
) => {
	const { execution, invoke } = createInvocation(profile, workload);
	for (let index = 1; index <= warmups; index++)
		await invoke(-index, shouldFail(index, traffic.errorRate));
	collectGarbage();
	const beforeMemory = memory();
	let peakRss = beforeMemory.rss;
	let peakHeap = beforeMemory.heapUsed;
	let activeExecutions = 0;
	let peakActiveExecutions = 0;
	const latenciesUs: number[] = [];
	const stateBytes: number[] = [];
	const eventCounts: number[] = [];
	let statesCaptured = 0;
	let truncatedStates = 0;
	let eventsDropped = 0;
	let next = 0;
	let eventLoopExpected = performance.now() + 10;
	const eventLoopDelaysMs: number[] = [];
	let eventLoopSampleIndex = 0;
	const sampler = setInterval(() => {
		const now = performance.now();
		const delay = Math.max(0, now - eventLoopExpected);
		if (eventLoopDelaysMs.length < 100_000) eventLoopDelaysMs.push(delay);
		else eventLoopDelaysMs[eventLoopSampleIndex++ % eventLoopDelaysMs.length] = delay;
		eventLoopExpected = now + 10;
		const current = memory();
		peakRss = Math.max(peakRss, current.rss);
		peakHeap = Math.max(peakHeap, current.heapUsed);
	}, 10);
	const cpuStart = process.cpuUsage();
	const startedAt = performance.now();
	await Promise.all(
		Array.from({ length: concurrency }, async () => {
			while (next < requests) {
				const iteration = next++;
				activeExecutions++;
				peakActiveExecutions = Math.max(peakActiveExecutions, activeExecutions);
				const requestStartedAt = performance.now();
				const state = await invoke(iteration, shouldFail(iteration, traffic.errorRate));
				const latencyUs = (performance.now() - requestStartedAt) * 1_000;
				activeExecutions--;
				if (iteration % latencySampleEvery === 0) latenciesUs.push(latencyUs);
				if (!state) continue;
				assertCompleteCallTree(state);
				statesCaptured++;
				if (iteration % Math.max(1, Math.ceil(requests / 100_000)) === 0) {
					eventCounts.push(state.events.length);
					stateBytes.push(Buffer.byteLength(JSON.stringify(state), 'utf8'));
				}
				if (state.truncated) {
					truncatedStates++;
					eventsDropped += state.truncated.eventsDropped;
				}
			}
		}),
	);
	const elapsedMs = performance.now() - startedAt;
	const cpu = process.cpuUsage(cpuStart);
	clearInterval(sampler);
	const endingMemory = memory();
	peakRss = Math.max(peakRss, endingMemory.rss);
	peakHeap = Math.max(peakHeap, endingMemory.heapUsed);
	collectGarbage();
	const afterGcMemory = memory();
	const stats = execution.getStats();

	return {
		mode,
		workload,
		traffic: traffic.name,
		errorRate: traffic.errorRate,
		profile,
		concurrency,
		repetition,
		requests,
		p50Us: rounded(percentile(latenciesUs, 50)),
		p95Us: rounded(percentile(latenciesUs, 95)),
		p99Us: rounded(percentile(latenciesUs, 99)),
		rps: rounded(requests / (elapsedMs / 1_000)),
		cpuUsPerRequest: rounded((cpu.user + cpu.system) / requests),
		peakActiveExecutions,
		peakRssMb: rounded(peakRss / 1024 / 1024),
		peakHeapMb: rounded(peakHeap / 1024 / 1024),
		postGcHeapDeltaKb: rounded((afterGcMemory.heapUsed - beforeMemory.heapUsed) / 1024),
		eventLoopDelayP99Ms: rounded(percentile(eventLoopDelaysMs, 99)),
		statesCaptured,
		eventsP50: eventCounts.length ? percentile(eventCounts, 50) : undefined,
		stateBytesP50: stateBytes.length ? percentile(stateBytes, 50) : undefined,
		stateBytesP95: stateBytes.length ? percentile(stateBytes, 95) : undefined,
		truncatedStates,
		eventsDropped,
		repeatedCallsSuppressed: stats.repeatedCallsSuppressed,
		peakRecorderBytes: stats.peakActiveEstimatedBytes,
		memoryPressureExecutions: stats.memoryPressureExecutions,
		valuesDroppedByMemoryBudget: stats.valuesDroppedByMemoryBudget,
		eventsDroppedByMemoryBudget: stats.eventsDroppedByMemoryBudget,
		partialErrorSnapshots: stats.partialErrorSnapshots,
	};
};

const runSoak = async () => {
	const workload = (process.env.RASPUTIN_SOAK_WORKLOAD as Workload | undefined) ?? 'fast';
	const requests = Math.floor(numberFromEnv('RASPUTIN_SOAK_REQUESTS', 10_000_000));
	const concurrency = Math.floor(numberFromEnv('RASPUTIN_SOAK_CONCURRENCY', 10));
	const errorRate = Math.min(1, Math.max(0, Number(process.env.RASPUTIN_SOAK_ERROR_RATE ?? 0.001)));
	const traffic = { name: `errors-${errorRate * 100}pct`, errorRate };
	console.log(
		`soak / ${workload} / ${traffic.name} / c${concurrency} / ${requests.toLocaleString()} executions`,
	);
	return [
		await runScenario(
			'error-only',
			workload,
			traffic,
			concurrency,
			1,
			requests,
			Math.max(1, Math.ceil(requests / 100_000)),
		),
	];
};

const runMatrix = async () => {
	const results: Awaited<ReturnType<typeof runScenario>>[] = [];
	for (let repetition = 1; repetition <= repetitions; repetition++) {
		const workloadOrder = repetition % 2 === 0 ? [...workloads].reverse() : workloads;
		for (const workload of workloadOrder) {
			for (const traffic of trafficProfiles) {
				for (const concurrency of concurrencies) {
					const profileOrder = repetition % 2 === 0 ? [...profiles].reverse() : profiles;
					for (const profile of profileOrder) {
						console.log(
							`${workload} / ${traffic.name} / ${profile} / c${concurrency} / ${repetition}/${repetitions}`,
						);
						results.push(
							await runScenario(
								profile,
								workload,
								traffic,
								concurrency,
								repetition,
								requestsFor(workload),
							),
						);
					}
				}
			}
		}
	}
	return results;
};

const results = mode === 'soak' ? await runSoak() : await runMatrix();
const summary =
	results.length === 1
		? results
		: [
				...new Set(
					results.map(
						(result) =>
							`${result.workload}|${result.traffic}|${result.profile}|${result.concurrency}`,
					),
				),
			].map((key) => {
				const [workload, traffic, profile, concurrency] = key.split('|');
				const runs = results.filter(
					(result) =>
						result.workload === workload &&
						result.traffic === traffic &&
						result.profile === profile &&
						result.concurrency === Number(concurrency),
				);
				const middle = <K extends keyof (typeof runs)[number]>(field: K) =>
					median(runs.map((run) => Number(run[field])));
				return {
					workload,
					traffic,
					profile,
					concurrency: Number(concurrency),
					runs: runs.length,
					p50Us: rounded(middle('p50Us')),
					p95Us: rounded(middle('p95Us')),
					p99Us: rounded(middle('p99Us')),
					rps: rounded(middle('rps')),
					cpuUsPerRequest: rounded(middle('cpuUsPerRequest')),
					peakRssMb: rounded(middle('peakRssMb')),
					postGcHeapDeltaKb: rounded(middle('postGcHeapDeltaKb')),
					eventLoopDelayP99Ms: rounded(middle('eventLoopDelayP99Ms')),
					statesCaptured: middle('statesCaptured'),
					eventsP50: runs[0]?.eventsP50 ?? '—',
					stateBytesP50: runs[0]?.stateBytesP50 ?? '—',
					truncatedStates: middle('truncatedStates'),
					eventsDropped: middle('eventsDropped'),
					peakRecorderBytes: middle('peakRecorderBytes'),
					memoryPressureExecutions: middle('memoryPressureExecutions'),
					valuesDroppedByMemoryBudget: middle('valuesDroppedByMemoryBudget'),
					eventsDroppedByMemoryBudget: middle('eventsDroppedByMemoryBudget'),
					partialErrorSnapshots: middle('partialErrorSnapshots'),
				};
			});

await mkdir(outputRoot, { recursive: true });
const resultPath = join(outputRoot, `${mode}-error-only-results.json`);
await writeFile(
	resultPath,
	JSON.stringify(
		{
			generatedAt: new Date().toISOString(),
			configuration: {
				mode,
				warmups,
				repetitions,
				concurrencies,
				wideCalls,
				uniqueCalls,
				asyncBranches,
			},
			results,
		},
		null,
		2,
	),
);
console.table(summary);
console.log(`Detailed ${mode} recorder benchmark results: ${resultPath}`);
