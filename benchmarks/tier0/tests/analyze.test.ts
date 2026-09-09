import { describe, expect, test } from 'bun:test';
import { analyze, type GateConfig, parseGateConfig, slopeIncreaseDetected } from '../analyze.ts';
import type { WorkerCaseResult, WorkerResult } from '../worker.ts';

const gates: GateConfig = {
	defaultMaxRatio: 1.15,
	improvementRatio: 0.9,
	cases: { 'slow.case': { maxRatio: 2 } },
	sweeps: {
		total: { expectedSlope: 1, maxSlope: 1.15, maxSlopeIncrease: 0.1 },
		perUnit: { expectedSlope: 0, maxSlope: 0.25, maxSlopeIncrease: 0.1 },
	},
	waivers: [
		{ gate: 'waived.case', reason: 'known until the serializer lands', expires: '2999-01-01' },
	],
};

const samples = (center: number, seed: number, count = 20, spread = 0.04) => {
	let state = seed;
	return Array.from({ length: count }, () => {
		state = (state * 1103515245 + 12345) % 2 ** 31;
		return center * (1 + spread * ((state / 2 ** 31) * 2 - 1));
	});
};

const caseResult = (
	id: string,
	center: number,
	seed: number,
	extra: Partial<WorkerCaseResult> = {},
): WorkerCaseResult => ({
	id,
	mechanism: 'M1',
	unit: 'ns/value',
	iterationsPerBatch: 100,
	batches: samples(center, seed),
	warmupMs: 250,
	budgetLimited: false,
	...extra,
});

const run = (
	cases: WorkerCaseResult[],
	tripwires: WorkerResult['tripwires'] = [],
): WorkerResult => ({
	root: '/sdk',
	inject: null,
	runtime: { name: 'node', version: '22' },
	startedAt: '2026-01-01T00:00:00Z',
	finishedAt: '2026-01-01T00:01:00Z',
	cases,
	tripwires,
	sink: 0,
});

const sweep = (group: string, exponent: number, seed: number, scale = 1) =>
	[10, 100, 1000].map((n, index) =>
		caseResult(`${group}-${n}`, scale * n ** exponent, seed + index, { sweep: { group, n } }),
	);

describe('case gates', () => {
	test('classifies pass, fail, warn, improved, waived, and unavailable', () => {
		const baseline = [
			caseResult('same.case', 100, 1),
			caseResult('slow.case', 100, 2),
			caseResult('regressed.case', 100, 3),
			caseResult('borderline.case', 100, 4, { batches: samples(100, 4, 6, 0.3) }),
			caseResult('faster.case', 100, 5),
			caseResult('waived.case', 100, 6),
			caseResult('missing.case', 100, 7),
			caseResult('gone.case', 100, 8, {
				batches: [],
				iterationsPerBatch: 0,
				unavailable: 'module not present',
			}),
		];
		const comparison = [
			caseResult('same.case', 102, 11),
			caseResult('slow.case', 180, 12),
			caseResult('regressed.case', 150, 13),
			caseResult('borderline.case', 118, 14, { batches: samples(118, 14, 6, 0.3) }),
			caseResult('faster.case', 60, 15),
			caseResult('waived.case', 300, 16),
			caseResult('gone.case', 100, 18),
		];
		const analysis = analyze([run(baseline)], [run(comparison)], gates, new Date('2026-06-01'));
		const status = Object.fromEntries(analysis.cases.map((item) => [item.id, item.status]));
		expect(status).toEqual({
			'same.case': 'pass',
			'slow.case': 'pass',
			'regressed.case': 'fail',
			'borderline.case': 'warn',
			'faster.case': 'improved',
			'waived.case': 'waived',
			'missing.case': 'unavailable',
			'gone.case': 'unavailable',
		});
		expect(analysis.verdict).toBe('fail');
		expect(analysis.cases.find((item) => item.id === 'gone.case')?.reason).toContain(
			'module not present',
		);
	});

	test('expired waivers no longer apply', () => {
		const analysis = analyze(
			[run([caseResult('waived.case', 100, 1)])],
			[run([caseResult('waived.case', 300, 2)])],
			gates,
			new Date('3000-01-01'),
		);
		expect(analysis.cases[0]?.status).toBe('fail');
	});

	test('pools batches across rounds and remembers budget-limited rounds', () => {
		const analysis = analyze(
			[run([caseResult('a', 100, 1)]), run([caseResult('a', 100, 2)])],
			[run([caseResult('a', 100, 3, { budgetLimited: true })]), run([caseResult('a', 100, 4)])],
			gates,
		);
		expect(analysis.cases[0]?.baseline?.samples).toBe(40);
		expect(analysis.cases[0]?.comparison?.budgetLimited).toBe(true);
		expect(analysis.cases[0]?.reason).toContain('budget-limited');
	});
});

describe('sweep gates', () => {
	test('passes a linear sweep against a linear expectation', () => {
		const analysis = analyze([run(sweep('total', 1, 1))], [run(sweep('total', 1, 21))], gates);
		expect(analysis.sweeps[0]?.status).toBe('pass');
		expect(analysis.sweeps[0]?.comparisonSlope?.estimate).toBeCloseTo(1, 1);
	});

	test('fails when the comparison exponent is above the maximum', () => {
		const analysis = analyze([run(sweep('total', 1, 1))], [run(sweep('total', 1.6, 21))], gates);
		expect(analysis.sweeps[0]?.status).toBe('fail');
		expect(analysis.sweeps[0]?.reason).toContain('exceeds 1.15');
		expect(slopeIncreaseDetected(analysis.sweeps[0]!.slopeIncrease, analysis.sweeps[0]!.gate)).toBe(
			true,
		);
	});

	test('fails on a slope increase even while under the absolute maximum', () => {
		const analysis = analyze(
			[run(sweep('perUnit', -0.3, 1))],
			[run(sweep('perUnit', 0.2, 21))],
			gates,
		);
		expect(analysis.sweeps[0]?.status).toBe('fail');
		expect(analysis.sweeps[0]?.reason).toContain('rose');
	});

	test('ignores slope changes that stay at or below the expected exponent', () => {
		const analysis = analyze(
			[run(sweep('perUnit', -0.3, 1))],
			[run(sweep('perUnit', -0.05, 21))],
			gates,
		);
		expect(analysis.sweeps[0]?.status).toBe('pass');
	});

	test('uses only the absolute gate when the baseline lacks the sweep', () => {
		const analysis = analyze([run([])], [run(sweep('perUnit', 0.8, 21))], gates);
		expect(analysis.sweeps[0]?.baselineSlope).toBeNull();
		expect(analysis.sweeps[0]?.status).toBe('fail');
	});

	test('rejects sweeps without a configured gate', () => {
		expect(() =>
			analyze([run(sweep('unknown', 1, 1))], [run(sweep('unknown', 1, 2))], gates),
		).toThrow('no gate');
	});
});

describe('tripwires', () => {
	test('fails when the comparison arm breaks a tripwire the baseline kept', () => {
		const analysis = analyze(
			[run([], [{ id: 'parity.x', ok: true, detail: {} }])],
			[run([], [{ id: 'parity.x', ok: false, detail: { plain: 1, instrumented: 0 } }])],
			gates,
		);
		expect(analysis.tripwires[0]?.status).toBe('fail');
		expect(analysis.tripwires[0]?.reason).toBe('fails on the comparison arm');
	});

	test('reports unavailable when no arm could run it', () => {
		const analysis = analyze(
			[run([], [{ id: 'parity.x', ok: null, detail: {} }])],
			[run([], [{ id: 'parity.x', ok: null, detail: {} }])],
			gates,
		);
		expect(analysis.tripwires[0]?.status).toBe('unavailable');
	});
});

describe('parseGateConfig', () => {
	test('round-trips a valid config', () => {
		expect(parseGateConfig(JSON.parse(JSON.stringify(gates)))).toEqual(gates);
	});

	test('rejects a sweep without an expected slope', () => {
		expect(() =>
			parseGateConfig({ ...gates, sweeps: { total: { maxSlope: 1, maxSlopeIncrease: 0.1 } } }),
		).toThrow('expectedSlope');
	});

	test('rejects waivers without an expiry', () => {
		expect(() => parseGateConfig({ ...gates, waivers: [{ gate: 'x', reason: 'y' }] })).toThrow(
			'expires',
		);
	});
});
