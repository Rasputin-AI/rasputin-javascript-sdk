import { writeFileSync } from 'node:fs';
import { type CaseDefinition, cases, type Injection, tripwires } from './cases.ts';
import { CaseUnavailable, type SdkModules } from './sdk-modules.ts';

// One process measures one case: JIT and heap state left behind by an earlier case in the same
// process was observed to change a later case's steady-state cost several-fold.
export type WorkerJob = { kind: 'case'; id: string } | { kind: 'tripwires' };

export type WorkerOptions = {
	root: string;
	inject: Injection | null;
	job: WorkerJob;
	outFile: string;
	/** Wall-clock budget per case; slow mechanisms get fewer, single-iteration batches. */
	caseBudgetMs: number;
};

export type WorkerCaseResult = {
	id: string;
	mechanism: string;
	unit: string;
	sweep?: { group: string; n: number };
	iterationsPerBatch: number;
	/** Nanoseconds per unit, one entry per timed batch. */
	batches: number[];
	warmupMs: number;
	budgetLimited: boolean;
	metrics?: Record<string, number>;
	unavailable?: string;
};

export type WorkerTripwireResult = {
	id: string;
	ok: boolean | null;
	detail: Record<string, unknown>;
	unavailable?: string;
};

export type WorkerResult = {
	root: string;
	inject: Injection | null;
	runtime: { name: 'bun' | 'node'; version: string };
	startedAt: string;
	finishedAt: string;
	cases: WorkerCaseResult[];
	tripwires: WorkerTripwireResult[];
	sink: number;
};

const runtimeIdentity = (): WorkerResult['runtime'] =>
	process.versions.bun
		? { name: 'bun', version: process.versions.bun }
		: { name: 'node', version: process.versions.node };

const WARMUP_MIN_MS = 250;
const WARMUP_CHUNK_MS = 50;

// Every op result folds into this value, which is written to the output file, so the JIT cannot
// discard an op whose result is otherwise unused.
let sink = 0;

const runIterations = async (op: () => unknown, iterations: number) => {
	const started = performance.now();
	for (let index = 0; index < iterations; index++) {
		const result = op();
		const value = result instanceof Promise ? await result : result;
		sink = (sink + (typeof value === 'number' ? value : value === undefined ? 0 : 1)) | 0;
	}
	return (performance.now() - started) * 1e6;
};

const measureCase = async (
	definition: CaseDefinition,
	sdk: SdkModules,
	options: WorkerOptions,
): Promise<WorkerCaseResult> => {
	const base = {
		id: definition.id,
		mechanism: definition.mechanism,
		unit: definition.unit,
		sweep: definition.sweep,
	};
	let prepared: Awaited<ReturnType<CaseDefinition['prepare']>>;
	try {
		prepared = await definition.prepare(sdk, options.root, options.inject);
	} catch (error) {
		if (error instanceof CaseUnavailable) {
			return {
				...base,
				iterationsPerBatch: 0,
				batches: [],
				warmupMs: 0,
				budgetLimited: false,
				unavailable: error.message,
			};
		}
		throw error;
	}
	try {
		const budgetNs = options.caseBudgetMs * 1e6;
		const plan = await warmUp(prepared.op, budgetNs);
		let iterations = Math.min(
			1_000_000,
			Math.max(1, Math.round((definition.minBatchMs * 1e6) / plan.steadyNs)),
		);
		let batches = definition.batches;
		const remainingNs = budgetNs - plan.elapsedNs;
		const budgetLimited = plan.budgetLimited || batches * iterations * plan.steadyNs > remainingNs;
		if (budgetLimited) {
			batches = Math.max(
				3,
				Math.min(batches, Math.floor(remainingNs / (iterations * plan.steadyNs))),
			);
			iterations = Math.max(
				1,
				Math.min(iterations, Math.floor(remainingNs / (batches * plan.steadyNs))),
			);
		}
		const samples: number[] = [];
		for (let batch = 0; batch < batches; batch++) {
			const totalNs = await runIterations(prepared.op, iterations);
			samples.push(totalNs / iterations / prepared.perOpDivisor);
		}
		return {
			...base,
			iterationsPerBatch: iterations,
			batches: samples,
			warmupMs: plan.elapsedNs / 1e6,
			budgetLimited,
			metrics: prepared.metrics,
		};
	} finally {
		prepared.teardown?.();
	}
};

// The first call of an op can run several times slower than steady state (cold JIT tiers, first
// GC of the fixture), so batches are sized from the per-op cost seen at the end of the warmup.
const warmUp = async (op: () => unknown, budgetNs: number) => {
	const started = performance.now();
	const elapsed = () => (performance.now() - started) * 1e6;
	let steadyNs = Math.max(await runIterations(op, 1), 1);
	if (steadyNs * 4 > budgetNs) {
		return { steadyNs, elapsedNs: elapsed(), budgetLimited: true };
	}
	let chunks = 0;
	while (chunks < 2 || elapsed() < WARMUP_MIN_MS * 1e6) {
		const iterations = Math.max(
			1,
			Math.min(1_000_000, Math.round((WARMUP_CHUNK_MS * 1e6) / steadyNs)),
		);
		steadyNs = Math.max((await runIterations(op, iterations)) / iterations, 1);
		chunks += 1;
		if (elapsed() > budgetNs / 3) return { steadyNs, elapsedNs: elapsed(), budgetLimited: true };
	}
	return { steadyNs, elapsedNs: elapsed(), budgetLimited: false };
};

const runTripwires = async (sdk: SdkModules, root: string) => {
	const results: WorkerTripwireResult[] = [];
	for (const tripwire of tripwires) {
		try {
			const outcome = await tripwire.run(sdk, root);
			results.push({ id: tripwire.id, ...outcome });
		} catch (error) {
			if (!(error instanceof CaseUnavailable)) throw error;
			results.push({ id: tripwire.id, ok: null, detail: {}, unavailable: error.message });
		}
	}
	return results;
};

export const runWorker = async (sdk: SdkModules, options: WorkerOptions) => {
	const startedAt = new Date().toISOString();
	const results: WorkerCaseResult[] = [];
	let tripwireResults: WorkerTripwireResult[] = [];
	const job = options.job;
	if (job.kind === 'tripwires') {
		tripwireResults = await runTripwires(sdk, options.root);
	} else {
		const definition = cases.find((candidate) => candidate.id === job.id);
		if (!definition) throw new Error(`unknown case ${job.id}`);
		results.push(await measureCase(definition, sdk, options));
	}
	const result: WorkerResult = {
		root: options.root,
		inject: options.inject,
		runtime: runtimeIdentity(),
		startedAt,
		finishedAt: new Date().toISOString(),
		cases: results,
		tripwires: tripwireResults,
		sink,
	};
	writeFileSync(options.outFile, JSON.stringify(result));
};
