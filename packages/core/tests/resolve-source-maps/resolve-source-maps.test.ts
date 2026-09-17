import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { framesToStackFrames } from '../../src/create-ingest-event/create-ingest-event';
import { finalizeResolution } from '../../src/create-ingest-event/finalize-resolution';
import { normalizeFrames } from '../../src/normalize-frames/normalize-frames';
import {
	clearSourceMapCache,
	resolveSourceMaps,
} from '../../src/resolve-source-maps/resolve-source-maps';
import {
	createIsolatedSourceMapFixture,
	type IsolatedSourceMapFixture,
} from '../source-map-fixture';

let fixture: IsolatedSourceMapFixture;

const lineContaining = (file: string, needle: string) => {
	const lines = readFileSync(file, 'utf8').split(/\r?\n/);
	const index = lines.findIndex((line) => line.includes(needle));
	if (index < 0) throw new Error(`"${needle}" not found in ${file}`);
	return index + 1;
};

beforeAll(async () => {
	clearSourceMapCache();
	fixture = await createIsolatedSourceMapFixture();
});

afterAll(() => fixture?.cleanup());

describe('resolveSourceMaps', () => {
	test('tsc sourceMap:true resolves to .ts', async () => {
		clearSourceMapCache();
		const generated = join(fixture.root, 'tsc-out/checkout.js');
		const line = lineContaining(generated, 'missing order');
		const { frames, resolution } = await resolveSourceMaps([
			{ file: generated, line, column: 0, function: 'processOrder' },
		]);

		expect(resolution).toBe('exact');
		expect(frames[0]?.original?.file.replaceAll('\\', '/')).toMatch(/src\/checkout\.ts$/);
		expect(frames[0]?.original?.line).toBeGreaterThanOrEqual(2);
		expect(frames[0]?.original?.line).toBeLessThanOrEqual(6);
		expect(frames[0]?.generated.file).toBe(generated);
		const stackFrames = framesToStackFrames(normalizeFrames(frames, { appRoot: fixture.root }));
		expect(stackFrames[0]?.filename.replaceAll('\\', '/')).toMatch(/src\/checkout\.ts$/);
		expect(finalizeResolution(resolution, stackFrames)).toBe('exact');
	});

	test('bun build --sourcemap=linked resolves to .ts', async () => {
		clearSourceMapCache();
		const generated = join(fixture.root, 'bun-out/checkout.js');
		const line = lineContaining(generated, 'missing order');
		const { frames, resolution } = await resolveSourceMaps([
			{ file: generated, line, column: 0, function: 'processOrder' },
		]);

		expect(resolution).toBe('exact');
		expect(frames[0]?.original?.file.replaceAll('\\', '/')).toMatch(/checkout\.ts$/);
		expect(frames[0]?.original?.line).toBeGreaterThanOrEqual(2);
		expect(frames[0]?.original?.line).toBeLessThanOrEqual(6);
	});

	test('inline data:application/json;base64 sourceMappingURL', async () => {
		clearSourceMapCache();
		const generated = join(fixture.root, 'inline.js');
		const line = lineContaining(generated, 'missing order');
		const { frames, resolution } = await resolveSourceMaps([{ file: generated, line, column: 0 }]);

		expect(resolution).toBe('exact');
		expect(frames[0]?.original?.file.replaceAll('\\', '/')).toMatch(/checkout\.ts$/);
	});

	test('already-.ts frames no-op as exact originals', async () => {
		clearSourceMapCache();
		const { frames, resolution } = await resolveSourceMaps([
			{ file: '/app/src/checkout.ts', line: 4, column: 2, function: 'processOrder' },
		]);

		expect(resolution).toBe('exact');
		expect(frames[0]?.original).toEqual({
			file: '/app/src/checkout.ts',
			line: 4,
			column: 2,
		});
	});

	test('missing map yields resolution none', async () => {
		clearSourceMapCache();
		const { frames, resolution } = await resolveSourceMaps([
			{ file: join(fixture.root, 'no-such-file.js'), line: 1, column: 0 },
		]);

		expect(resolution).toBe('none');
		expect(frames[0]?.original).toBeUndefined();
	});

	test('skips node: / native frames', async () => {
		clearSourceMapCache();
		const { frames, resolution } = await resolveSourceMaps([
			{ file: 'node:internal/modules/esm/module_job', line: 1, column: 1 },
			{ file: 'native', function: 'Array.forEach' },
		]);

		expect(resolution).toBe('none');
		expect(frames.every((f) => f.original === undefined)).toBe(true);
	});
});
