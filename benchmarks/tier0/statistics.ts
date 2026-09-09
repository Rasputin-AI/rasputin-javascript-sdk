export type RatioInterval = {
	estimate: number;
	lower99: number;
	upper99: number;
};

export const median = (values: number[]): number => {
	if (values.length === 0) throw new Error('median of empty sample');
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
};

const quantile = (sorted: number[], probability: number): number => {
	const position = (sorted.length - 1) * probability;
	const lower = Math.floor(position);
	const upper = Math.ceil(position);
	return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
};

const randomGenerator = (seed: number) => {
	let state = seed >>> 0;
	return () => {
		state += 0x6d2b79f5;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
};

const resampleMedian = (values: number[], random: () => number): number => {
	const sample: number[] = new Array(values.length);
	for (let index = 0; index < values.length; index++) {
		sample[index] = values[Math.floor(random() * values.length)]!;
	}
	return median(sample);
};

/**
 * Ratio of medians (comparison / baseline) with a two-sample bootstrap 99% interval.
 * Each arm is resampled independently because samples come from separate processes.
 */
export const bootstrapMedianRatio = (
	baseline: number[],
	comparison: number[],
	seed: number,
	replicates = 4_000,
): RatioInterval => {
	const estimate = median(comparison) / median(baseline);
	const random = randomGenerator(seed);
	const ratios: number[] = new Array(replicates);
	for (let replicate = 0; replicate < replicates; replicate++) {
		ratios[replicate] = resampleMedian(comparison, random) / resampleMedian(baseline, random);
	}
	ratios.sort((left, right) => left - right);
	return { estimate, lower99: quantile(ratios, 0.005), upper99: quantile(ratios, 0.995) };
};

/** Least-squares slope of log(y) against log(x); 1 is linear, 2 is quadratic. */
const logLogSlope = (points: Array<{ x: number; y: number }>): number => {
	if (points.length < 2) throw new Error('slope needs at least two points');
	const logs = points.map((point) => ({ x: Math.log(point.x), y: Math.log(point.y) }));
	const meanX = logs.reduce((total, point) => total + point.x, 0) / logs.length;
	const meanY = logs.reduce((total, point) => total + point.y, 0) / logs.length;
	let covariance = 0;
	let variance = 0;
	for (const point of logs) {
		covariance += (point.x - meanX) * (point.y - meanY);
		variance += (point.x - meanX) ** 2;
	}
	if (variance === 0) throw new Error('slope needs distinct x values');
	return covariance / variance;
};

export type SweepPoint = { x: number; samples: number[] };

export type SlopeInterval = {
	estimate: number;
	lower99: number;
	upper99: number;
};

const pointMedians = (points: SweepPoint[], random: (() => number) | null) =>
	points.map((point) => ({
		x: point.x,
		y: random ? resampleMedian(point.samples, random) : median(point.samples),
	}));

/** Slope of the sweep with a bootstrap interval from resampling each point's timed batches. */
export const bootstrapSlope = (
	points: SweepPoint[],
	seed: number,
	replicates = 2_000,
): SlopeInterval => {
	const estimate = logLogSlope(pointMedians(points, null));
	const random = randomGenerator(seed);
	const slopes: number[] = new Array(replicates);
	for (let replicate = 0; replicate < replicates; replicate++) {
		slopes[replicate] = logLogSlope(pointMedians(points, random));
	}
	slopes.sort((left, right) => left - right);
	return { estimate, lower99: quantile(slopes, 0.005), upper99: quantile(slopes, 0.995) };
};

/** comparison slope minus baseline slope, resampling both arms independently. */
export const bootstrapSlopeDifference = (
	baseline: SweepPoint[],
	comparison: SweepPoint[],
	seed: number,
	replicates = 2_000,
): SlopeInterval => {
	const estimate =
		logLogSlope(pointMedians(comparison, null)) - logLogSlope(pointMedians(baseline, null));
	const random = randomGenerator(seed);
	const differences: number[] = new Array(replicates);
	for (let replicate = 0; replicate < replicates; replicate++) {
		differences[replicate] =
			logLogSlope(pointMedians(comparison, random)) - logLogSlope(pointMedians(baseline, random));
	}
	differences.sort((left, right) => left - right);
	return { estimate, lower99: quantile(differences, 0.005), upper99: quantile(differences, 0.995) };
};
