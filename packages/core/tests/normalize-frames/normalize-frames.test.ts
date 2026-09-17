import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { normalizeFrames } from '../../src/normalize-frames/normalize-frames';
import {
	clearSourceMapCache,
	resolveSourceMaps,
} from '../../src/resolve-source-maps/resolve-source-maps';
import {
	createIsolatedSourceMapFixture,
	type IsolatedSourceMapFixture,
} from '../source-map-fixture';

const appRoot = resolve('__normalize-frames-fake-app__');
let sourceMapFixture: IsolatedSourceMapFixture;

describe('normalizeFrames', () => {
	test('strips appRoot to repo-relative paths', () => {
		const [frame] = normalizeFrames(
			[
				{
					generated: { file: join(appRoot, 'dist/checkout.js'), line: 10, column: 2 },
					original: { file: join(appRoot, 'src/routes/checkout.ts'), line: 4, column: 2 },
					function: 'processOrder',
				},
			],
			{ appRoot },
		);

		expect(frame?.generated.file).toBe('dist/checkout.js');
		expect(frame?.original?.file).toBe('src/routes/checkout.ts');
		expect(frame?.in_app).toBe(true);
	});

	test('collapses ../ segments from source-map sources', () => {
		const [frame] = normalizeFrames(
			[
				{
					generated: { file: join(appRoot, 'dist/index.js'), line: 1, column: 0 },
					original: {
						file: join(appRoot, 'dist/../src/routes/checkout.ts'),
						line: 4,
						column: 2,
					},
				},
			],
			{ appRoot },
		);

		expect(frame?.original?.file).toBe('src/routes/checkout.ts');
		expect(frame?.in_app).toBe(true);
	});

	test('relative paths with .. normalize under appRoot', () => {
		const [frame] = normalizeFrames(
			[
				{
					generated: { file: 'dist/index.js', line: 1 },
					original: { file: 'dist/../src/checkout.ts', line: 2 },
				},
			],
			{ appRoot },
		);

		expect(frame?.generated.file).toBe('dist/index.js');
		expect(frame?.original?.file).toBe('src/checkout.ts');
		expect(frame?.in_app).toBe(true);
	});

	test('node_modules is not in_app', () => {
		const [frame] = normalizeFrames(
			[
				{
					generated: {
						file: join(appRoot, 'node_modules/lodash/index.js'),
						line: 1,
						column: 1,
					},
				},
			],
			{ appRoot },
		);

		expect(frame?.generated.file).toBe('node_modules/lodash/index.js');
		expect(frame?.in_app).toBe(false);
	});

	test('paths outside appRoot are not in_app', () => {
		const [frame] = normalizeFrames([{ generated: { file: '/usr/lib/node/events.js', line: 1 } }], {
			appRoot,
		});

		expect(frame?.in_app).toBe(false);
		expect(frame?.generated.file.replaceAll('\\', '/')).toContain('/usr/lib/node/events.js');
	});

	test('uses package identity when a deployed source file is outside the display root', () => {
		const physicalFile = resolve('fixtures/src/thrower.ts');
		const [frame] = normalizeFrames([{ generated: { file: physicalFile, line: 4 } }], {
			appRoot: resolve('core'),
		});

		expect(frame).toMatchObject({
			generated: { file: 'src/thrower.ts', line: 4 },
			in_app: true,
			source: {
				packageName: '@rasputin-ai/fixtures',
				packageRelativePath: 'src/thrower.ts',
				line: 4,
			},
		});
	});

	test('runtime / scheme frames are not in_app', () => {
		const frames = normalizeFrames(
			[
				{ generated: { file: 'node:internal/modules/esm/module_job', line: 1 } },
				{ generated: { file: 'native' }, function: 'Array.forEach' },
				{ generated: { file: '<anonymous>', line: 1, column: 1 } },
			],
			{ appRoot },
		);

		expect(frames.every((f) => f.in_app === false)).toBe(true);
	});

	test('posixifies windows separators', () => {
		const [frame] = normalizeFrames(
			[
				{
					generated: { file: `${appRoot}\\src\\main.ts`, line: 1 },
					original: { file: `${appRoot}\\src\\main.ts`, line: 1 },
				},
			],
			{ appRoot },
		);

		expect(frame?.original?.file).toBe('src/main.ts');
		expect(frame?.in_app).toBe(true);
	});
});

describe('normalizeFrames after resolveSourceMaps', () => {
	beforeAll(async () => {
		clearSourceMapCache();
		sourceMapFixture = await createIsolatedSourceMapFixture();
	});

	afterAll(() => sourceMapFixture?.cleanup());

	test('tsc output maps to repo-relative src/checkout.ts', async () => {
		clearSourceMapCache();
		const generated = join(sourceMapFixture.root, 'tsc-out/checkout.js');
		const { frames: resolved } = await resolveSourceMaps([
			{ file: generated, line: 4, column: 8, function: 'processOrder' },
		]);

		const [frame] = normalizeFrames(resolved, { appRoot: sourceMapFixture.root });

		expect(frame?.in_app).toBe(true);
		expect(frame?.original?.file).toBe('src/checkout.ts');
		expect(frame?.generated.file).toBe('tsc-out/checkout.js');
	});
});
