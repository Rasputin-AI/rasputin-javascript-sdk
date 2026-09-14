import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const measurementsPath = join(import.meta.dir, '..', '.rasputin', 'measurements.json');

const readMeasurements = () => {
	if (!existsSync(measurementsPath)) {
		throw new Error('missing .rasputin/measurements.json — run scripts/build-both.ts first');
	}
	const value: unknown = JSON.parse(readFileSync(measurementsPath, 'utf8'));
	if (!value || typeof value !== 'object') throw new Error('measurements.json is not an object');
	return value;
};

const numberField = (value: object, key: string): number => {
	if (!(key in value)) throw new Error(`missing ${key}`);
	const field = Reflect.get(value, key);
	if (typeof field !== 'number') throw new Error(`${key} is not a number`);
	return field;
};

describe('browser fixture measurements', () => {
	test('records build time and bundle inflation', () => {
		const measurements = readMeasurements();
		const instrumentedBuildMs = numberField(measurements, 'instrumentedBuildMs');
		const plainBuildMs = numberField(measurements, 'plainBuildMs');
		const gzipInflation = numberField(measurements, 'gzipInflation');
		const instrumentedJsGzip = numberField(measurements, 'instrumentedJsGzip');
		const plainJsGzip = numberField(measurements, 'plainJsGzip');
		expect(instrumentedBuildMs).toBeGreaterThan(0);
		expect(plainBuildMs).toBeGreaterThan(0);
		expect(instrumentedJsGzip).toBeGreaterThan(plainJsGzip);
		expect(gzipInflation).toBe(instrumentedJsGzip - plainJsGzip);
		const noneDepJsGzip = numberField(measurements, 'noneDepJsGzip');
		const fullDepJsGzip = numberField(measurements, 'fullDepJsGzip');
		expect(instrumentedJsGzip).toBeGreaterThanOrEqual(noneDepJsGzip);
		expect(fullDepJsGzip).toBeGreaterThanOrEqual(instrumentedJsGzip);
		expect(numberField(measurements, 'provenanceModules')).toBeGreaterThan(0);
		console.log(
			`build instrumented=${instrumentedBuildMs}ms plain=${plainBuildMs}ms gzip inflation=${gzipInflation}B provenanceModules=${numberField(measurements, 'provenanceModules')} N=${numberField(measurements, 'provenanceN')} P=${numberField(measurements, 'provenanceP')} A=${numberField(measurements, 'provenanceA')} M=${numberField(measurements, 'provenanceM')}`,
		);
	});
});
