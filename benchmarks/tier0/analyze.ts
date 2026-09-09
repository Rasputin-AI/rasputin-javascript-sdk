import {
	bootstrapMedianRatio,
	bootstrapSlope,
	bootstrapSlopeDifference,
	median,
	type RatioInterval,
	type SlopeInterval,
	type SweepPoint,
} from './statistics.ts';
import type { WorkerCaseResult, WorkerResult } from './worker.ts';

export type SweepGate = {
	/** Slope a healthy implementation shows: 0 for per-unit or truncated metrics, 1 for whole-input metrics. */
	expectedSlope: number;
	maxSlope: number;
	maxSlopeIncrease: number;
};

export type GateConfig = {
	defaultMaxRatio: number;
	improvementRatio: number;
	cases: Record<string, { maxRatio: number }>;
	sweeps: Record<string, SweepGate>;
	waivers: Array<{ gate: string; reason: string; expires: string }>;
};

export type GateStatus = 'pass' | 'fail' | 'warn' | 'improved' | 'unavailable' | 'waived';

export type ArmSummary = {
	median: number;
	samples: number;
	perRound: number[];
	values: number[];
	budgetLimited: boolean;
};

export type CaseAnalysis = {
	id: string;
	mechanism: string;
	unit: string;
	sweep?: { group: string; n: number };
	baseline: ArmSummary | null;
	comparison: ArmSummary | null;
	ratio: RatioInterval | null;
	maxRatio: number;
	status: GateStatus;
	reason: string;
	metrics: Record<string, number> | null;
};

export type SweepAnalysis = {
	group: string;
	points: Array<{ n: number; baselineNs: number | null; comparisonNs: number | null }>;
	baselineSlope: SlopeInterval | null;
	comparisonSlope: SlopeInterval | null;
	slopeIncrease: SlopeInterval | null;
	gate: SweepGate;
	status: GateStatus;
	reason: string;
};

export type TripwireAnalysis = {
	id: string;
	baseline: boolean | null;
	comparison: boolean | null;
	status: GateStatus;
	reason: string;
	detail: Record<string, unknown>;
};

export type Analysis = {
	cases: CaseAnalysis[];
	sweeps: SweepAnalysis[];
	tripwires: TripwireAnalysis[];
	summary: Record<GateStatus, number>;
	verdict: 'pass' | 'fail';
};

const casesById = (results: WorkerResult[]) => {
	const map = new Map<string, WorkerCaseResult[]>();
	for (const result of results) {
		for (const item of result.cases) {
			const list = map.get(item.id) ?? [];
			list.push(item);
			map.set(item.id, list);
		}
	}
	return map;
};

const pooled = (rounds: WorkerCaseResult[]): ArmSummary | null => {
	const available = rounds.filter(
		(round) => round.unavailable === undefined && round.batches.length > 0,
	);
	if (available.length === 0) return null;
	const values = available.flatMap((round) => round.batches);
	return {
		median: median(values),
		samples: values.length,
		values,
		perRound: available.map((round) => median(round.batches)),
		budgetLimited: available.some((round) => round.budgetLimited),
	};
};

const activeWaiver = (config: GateConfig, gate: string, now: Date) =>
	config.waivers.find(
		(waiver) => waiver.gate === gate && new Date(waiver.expires).getTime() >= now.getTime(),
	);

const seedFor = (label: string) => {
	let hash = 2166136261;
	for (let index = 0; index < label.length; index++) {
		hash ^= label.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
};

export const analyzeCases = (
	baselineRuns: WorkerResult[],
	comparisonRuns: WorkerResult[],
	config: GateConfig,
	now = new Date(),
): CaseAnalysis[] => {
	const baselineById = casesById(baselineRuns);
	const comparisonById = casesById(comparisonRuns);
	const ids = [...new Set([...baselineById.keys(), ...comparisonById.keys()])];
	return ids.map((id) => {
		const baselineRounds = baselineById.get(id) ?? [];
		const comparisonRounds = comparisonById.get(id) ?? [];
		const definition = comparisonRounds[0] ?? baselineRounds[0]!;
		const baseline = pooled(baselineRounds);
		const comparison = pooled(comparisonRounds);
		const maxRatio = config.cases[id]?.maxRatio ?? config.defaultMaxRatio;
		const metrics = comparisonRounds.find((round) => round.metrics)?.metrics ?? null;
		const base = {
			id,
			mechanism: definition.mechanism,
			unit: definition.unit,
			sweep: definition.sweep,
			maxRatio,
			metrics,
			baseline,
			comparison,
		};
		if (!comparison) {
			return {
				...base,
				ratio: null,
				status: 'unavailable',
				reason: comparisonRounds[0]?.unavailable ?? 'no comparison measurement',
			};
		}
		if (!baseline) {
			return {
				...base,
				ratio: null,
				status: 'unavailable',
				reason: `baseline: ${baselineRounds[0]?.unavailable ?? 'no baseline measurement'}`,
			};
		}
		const ratio = bootstrapMedianRatio(baseline.values, comparison.values, seedFor(id));
		const budgetNote =
			baseline.budgetLimited || comparison.budgetLimited ? ' (budget-limited batches)' : '';
		const waiver = activeWaiver(config, id, now);
		if (ratio.lower99 > maxRatio) {
			return waiver
				? {
						...base,
						ratio,
						status: 'waived',
						reason: `regression ${ratio.estimate.toFixed(3)}x waived: ${waiver.reason}`,
					}
				: {
						...base,
						ratio,
						status: 'fail',
						reason: `99% lower bound ${ratio.lower99.toFixed(3)}x exceeds ${maxRatio}x${budgetNote}`,
					};
		}
		if (ratio.estimate > maxRatio) {
			return {
				...base,
				ratio,
				status: 'warn',
				reason: `median ${ratio.estimate.toFixed(3)}x exceeds ${maxRatio}x but the interval reaches ${ratio.lower99.toFixed(3)}x${budgetNote}`,
			};
		}
		if (ratio.upper99 < config.improvementRatio) {
			return {
				...base,
				ratio,
				status: 'improved',
				reason: `99% upper bound ${ratio.upper99.toFixed(3)}x${budgetNote}`,
			};
		}
		return {
			...base,
			ratio,
			status: 'pass',
			reason: `${ratio.estimate.toFixed(3)}x [${ratio.lower99.toFixed(3)}, ${ratio.upper99.toFixed(3)}]${budgetNote}`,
		};
	});
};

/** True when the whole 99% interval of the slope change sits above the allowed increase. */
export const slopeIncreaseDetected = (slopeIncrease: SlopeInterval | null, gate: SweepGate) =>
	slopeIncrease !== null && slopeIncrease.lower99 > gate.maxSlopeIncrease;

const sweepPoints = (
	members: CaseAnalysis[],
	arm: 'baseline' | 'comparison',
): SweepPoint[] | null => {
	const points = members.flatMap((item) =>
		item[arm] ? [{ x: item.sweep!.n, samples: item[arm]!.values }] : [],
	);
	return points.length >= 2 ? points : null;
};

export const analyzeSweeps = (
	cases: CaseAnalysis[],
	config: GateConfig,
	now = new Date(),
): SweepAnalysis[] => {
	const groups = new Map<string, CaseAnalysis[]>();
	for (const item of cases) {
		if (!item.sweep) continue;
		const list = groups.get(item.sweep.group) ?? [];
		list.push(item);
		groups.set(item.sweep.group, list);
	}
	return [...groups.entries()].map(([group, members]) => {
		const sorted = [...members].sort((left, right) => left.sweep!.n - right.sweep!.n);
		const points = sorted.map((item) => ({
			n: item.sweep!.n,
			baselineNs: item.baseline?.median ?? null,
			comparisonNs: item.comparison?.median ?? null,
		}));
		const gate = config.sweeps[group];
		if (!gate) throw new Error(`sweep ${group} has no gate in gates.json`);
		const baselinePoints = sweepPoints(sorted, 'baseline');
		const comparisonPoints = sweepPoints(sorted, 'comparison');
		const baselineSlope = baselinePoints
			? bootstrapSlope(baselinePoints, seedFor(`${group}:baseline`))
			: null;
		const comparisonSlope = comparisonPoints
			? bootstrapSlope(comparisonPoints, seedFor(`${group}:comparison`))
			: null;
		const slopeIncrease =
			baselinePoints && comparisonPoints
				? bootstrapSlopeDifference(baselinePoints, comparisonPoints, seedFor(`${group}:increase`))
				: null;
		const base = { group, points, baselineSlope, comparisonSlope, slopeIncrease, gate };
		if (!comparisonSlope)
			return { ...base, status: 'unavailable', reason: 'fewer than two measured sweep points' };
		const failures: string[] = [];
		const warnings: string[] = [];
		const slopeText = `slope ${comparisonSlope.estimate.toFixed(2)} [${comparisonSlope.lower99.toFixed(2)}, ${comparisonSlope.upper99.toFixed(2)}]`;
		if (comparisonSlope.lower99 > gate.maxSlope)
			failures.push(`${slopeText} exceeds ${gate.maxSlope}`);
		else if (comparisonSlope.estimate > gate.maxSlope)
			warnings.push(`${slopeText} exceeds ${gate.maxSlope} but the interval reaches below it`);
		// A steeper slope only signals a complexity change once it is above what a healthy implementation shows;
		// below that, the sweep is still within its expected class and the ratio gates cover magnitude.
		if (slopeIncrease && baselineSlope && comparisonSlope.estimate > gate.expectedSlope) {
			const increaseText = `rose ${slopeIncrease.estimate.toFixed(2)} [${slopeIncrease.lower99.toFixed(2)}, ${slopeIncrease.upper99.toFixed(2)}] from ${baselineSlope.estimate.toFixed(2)}`;
			if (slopeIncreaseDetected(slopeIncrease, gate)) failures.push(`slope ${increaseText}`);
			else if (slopeIncrease.estimate > gate.maxSlopeIncrease)
				warnings.push(`slope ${increaseText}; interval includes smaller increases`);
		}
		if (failures.length === 0) {
			const summary = `${slopeText}${baselineSlope ? ` (baseline ${baselineSlope.estimate.toFixed(2)})` : ''}`;
			return warnings.length === 0
				? { ...base, status: 'pass', reason: summary }
				: { ...base, status: 'warn', reason: warnings.join('; ') };
		}
		const waiver = activeWaiver(config, group, now);
		return waiver
			? { ...base, status: 'waived', reason: `${failures.join('; ')}; waived: ${waiver.reason}` }
			: { ...base, status: 'fail', reason: [...failures, ...warnings].join('; ') };
	});
};

export const analyzeTripwires = (
	baselineRuns: WorkerResult[],
	comparisonRuns: WorkerResult[],
): TripwireAnalysis[] => {
	const ids = new Set(
		[...baselineRuns, ...comparisonRuns].flatMap((run) => run.tripwires.map((item) => item.id)),
	);
	return [...ids].map((id) => {
		const verdict = (runs: WorkerResult[]) => {
			const outcomes = runs.flatMap((run) => run.tripwires.filter((item) => item.id === id));
			if (outcomes.length === 0 || outcomes.every((item) => item.ok === null)) return null;
			return outcomes.every((item) => item.ok !== false);
		};
		const baseline = verdict(baselineRuns);
		const comparison = verdict(comparisonRuns);
		const detail =
			comparisonRuns.flatMap((run) => run.tripwires.filter((item) => item.id === id)).at(-1)
				?.detail ?? {};
		if (comparison === null)
			return {
				id,
				baseline,
				comparison,
				status: 'unavailable',
				reason: 'tripwire did not run on the comparison arm',
				detail,
			};
		if (!comparison) {
			return {
				id,
				baseline,
				comparison,
				status: 'fail',
				reason: baseline === false ? 'fails on both arms' : 'fails on the comparison arm',
				detail,
			};
		}
		return {
			id,
			baseline,
			comparison,
			status: 'pass',
			reason: baseline === false ? 'passes; the baseline arm failed' : 'passes on both arms',
			detail,
		};
	});
};

export const analyze = (
	baselineRuns: WorkerResult[],
	comparisonRuns: WorkerResult[],
	config: GateConfig,
	now = new Date(),
): Analysis => {
	const cases = analyzeCases(baselineRuns, comparisonRuns, config, now);
	const sweeps = analyzeSweeps(cases, config, now);
	const tripwires = analyzeTripwires(baselineRuns, comparisonRuns);
	const summary: Record<GateStatus, number> = {
		pass: 0,
		fail: 0,
		warn: 0,
		improved: 0,
		unavailable: 0,
		waived: 0,
	};
	for (const item of [...cases, ...sweeps, ...tripwires]) summary[item.status] += 1;
	return { cases, sweeps, tripwires, summary, verdict: summary.fail > 0 ? 'fail' : 'pass' };
};

export const parseGateConfig = (value: unknown): GateConfig => {
	if (typeof value !== 'object' || value === null)
		throw new Error('gates config must be an object');
	const record = value as Record<string, unknown>;
	const number = (item: unknown, label: string) => {
		if (typeof item !== 'number' || !Number.isFinite(item))
			throw new Error(`${label} must be a finite number`);
		return item;
	};
	const cases: GateConfig['cases'] = {};
	for (const [id, gate] of Object.entries(
		typeof record.cases === 'object' && record.cases !== null ? record.cases : {},
	)) {
		cases[id] = {
			maxRatio: number((gate as Record<string, unknown>).maxRatio, `cases.${id}.maxRatio`),
		};
	}
	const sweeps: GateConfig['sweeps'] = {};
	for (const [group, gate] of Object.entries(
		typeof record.sweeps === 'object' && record.sweeps !== null ? record.sweeps : {},
	)) {
		const item = gate as Record<string, unknown>;
		sweeps[group] = {
			expectedSlope: number(item.expectedSlope, `sweeps.${group}.expectedSlope`),
			maxSlope: number(item.maxSlope, `sweeps.${group}.maxSlope`),
			maxSlopeIncrease: number(item.maxSlopeIncrease, `sweeps.${group}.maxSlopeIncrease`),
		};
	}
	const waivers = Array.isArray(record.waivers) ? record.waivers : [];
	return {
		defaultMaxRatio: number(record.defaultMaxRatio, 'defaultMaxRatio'),
		improvementRatio: number(record.improvementRatio, 'improvementRatio'),
		cases,
		sweeps,
		waivers: waivers.map((waiver, index) => {
			const item = waiver as Record<string, unknown>;
			if (
				typeof item.gate !== 'string' ||
				typeof item.reason !== 'string' ||
				typeof item.expires !== 'string'
			) {
				throw new Error(`waivers[${index}] needs gate, reason, and expires`);
			}
			if (Number.isNaN(new Date(item.expires).getTime()))
				throw new Error(`waivers[${index}].expires is not a date`);
			return { gate: item.gate, reason: item.reason, expires: item.expires };
		}),
	};
};
