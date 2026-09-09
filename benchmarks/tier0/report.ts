import type { Analysis, CaseAnalysis } from './analyze.ts';

export type ArmDescription = {
	label: string;
	root: string;
	gitSha: string | null;
	dirty: boolean | null;
	inject: string | null;
};

export type ControlOutcome = {
	kind: 'negative' | 'positive';
	inject: string | null;
	expectedFailures: string[];
	observedFailures: string[];
	ok: boolean;
	reason: string;
};

export type HostDescription = {
	platform: string;
	release: string;
	arch: string;
	cpuModel: string;
	cpuCount: number;
	totalMemoryBytes: number;
	loadAverageAtStart: number[];
};

export type RunDescription = {
	runtime: { name: string; version: string };
	rounds: number;
	command: string[];
	startedAt: string;
	finishedAt: string;
	host: HostDescription;
	baseline: ArmDescription;
	comparison: ArmDescription;
	controls: ControlOutcome[];
	harnessValid: boolean;
};

const formatNs = (value: number | null) => {
	if (value === null) return 'n/a';
	if (value >= 1e9) return `${(value / 1e9).toFixed(2)} s`;
	if (value >= 1e6) return `${(value / 1e6).toFixed(2)} ms`;
	if (value >= 1e3) return `${(value / 1e3).toFixed(1)} µs`;
	return `${value.toFixed(value >= 10 ? 0 : 1)} ns`;
};

const ratioText = (item: CaseAnalysis) =>
	item.ratio
		? `${item.ratio.estimate.toFixed(3)}x [${item.ratio.lower99.toFixed(3)}, ${item.ratio.upper99.toFixed(3)}]`
		: 'n/a';

const armLine = (arm: ArmDescription) =>
	`${arm.label}: \`${arm.root}\`${arm.gitSha ? ` @ ${arm.gitSha.slice(0, 12)}${arm.dirty ? ' (dirty)' : ''}` : ''}${arm.inject ? ` inject=${arm.inject}` : ''}`;

export const reportMarkdown = (analysis: Analysis, run: RunDescription): string =>
	[
		'# Tier-0 mechanism benchmarks',
		'',
		`Runtime ${run.runtime.name} ${run.runtime.version}; ${run.rounds} rounds, each case measured in its own fresh process per arm with the arms paired back to back.`,
		`Host: ${run.host.cpuModel} × ${run.host.cpuCount}, ${(run.host.totalMemoryBytes / 2 ** 30).toFixed(1)} GiB, ${run.host.platform} ${run.host.release} ${run.host.arch}; load at start ${run.host.loadAverageAtStart.map((value) => value.toFixed(2)).join(' ')}.`,
		`Started ${run.startedAt}, finished ${run.finishedAt}. Command: \`${run.command.join(' ')}\``,
		'',
		`- ${armLine(run.baseline)}`,
		`- ${armLine(run.comparison)}`,
		'',
		`Verdict: **${analysis.verdict}** (${Object.entries(analysis.summary)
			.filter(([, count]) => count > 0)
			.map(([status, count]) => `${count} ${status}`)
			.join(
				', ',
			)}).${run.harnessValid ? '' : ' **Harness controls failed; do not trust the verdict.**'}`,
		'',
		'Ratios are comparison/baseline medians over pooled timed batches with a two-sample bootstrap 99% interval. A gate fails only when the whole interval is above the limit.',
		'',
		'## Cases',
		'',
		'| Case | Unit | Baseline | Comparison | Ratio | Limit | Status | Note |',
		'| --- | --- | ---: | ---: | ---: | ---: | --- | --- |',
		...analysis.cases.map(
			(item) =>
				`| ${item.id} | ${item.unit} | ${formatNs(item.baseline?.median ?? null)} | ${formatNs(item.comparison?.median ?? null)} | ${ratioText(item)} | ${item.maxRatio}x | ${item.status} | ${item.reason} |`,
		),
		'',
		'## Scaling exponents',
		'',
		'Least-squares slope of log(time) against log(size) with a bootstrap 99% interval: 1 is linear, 2 is quadratic, 0 is flat.',
		'The increase gate only applies once the comparison slope is above the expected slope for the metric.',
		'',
		'| Sweep | Points | Baseline slope | Comparison slope | Expected | Max | Status | Note |',
		'| --- | --- | ---: | ---: | ---: | ---: | --- | --- |',
		...analysis.sweeps.map(
			(item) =>
				`| ${item.group} | ${item.points.map((point) => `${point.n}: ${formatNs(point.comparisonNs)}`).join('; ')} | ${item.baselineSlope?.estimate.toFixed(2) ?? 'n/a'} | ${item.comparisonSlope?.estimate.toFixed(2) ?? 'n/a'} | ${item.gate.expectedSlope} | ${item.gate.maxSlope} | ${item.status} | ${item.reason} |`,
		),
		'',
		'## Semantic tripwires',
		'',
		'| Tripwire | Baseline | Comparison | Status | Note |',
		'| --- | --- | --- | --- | --- |',
		...analysis.tripwires.map(
			(item) =>
				`| ${item.id} | ${item.baseline === null ? 'n/a' : item.baseline ? 'ok' : 'fail'} | ${item.comparison === null ? 'n/a' : item.comparison ? 'ok' : 'fail'} | ${item.status} | ${item.reason} ${JSON.stringify(item.detail)} |`,
		),
		'',
		...(run.controls.length === 0
			? [
					'Controls were not run; pass `--controls` to prove the harness can detect injected regressions.',
				]
			: [
					'## Harness controls',
					'',
					'| Control | Injection | Expected failures | Observed failures | Outcome |',
					'| --- | --- | --- | --- | --- |',
					...run.controls.map(
						(control) =>
							`| ${control.kind} | ${control.inject ?? 'none'} | ${control.expectedFailures.join(', ') || 'none'} | ${control.observedFailures.join(', ') || 'none'} | ${control.ok ? 'ok' : `FAILED: ${control.reason}`} |`,
					),
				]),
		'',
	].join('\n');
