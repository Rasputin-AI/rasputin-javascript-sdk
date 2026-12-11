import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { bundlers, copyFixtureApp } from './builds';

const directories: string[] = [];
const bundlerNames = Object.keys(bundlers) as Array<keyof typeof bundlers>;
// tsup passes esbuild `sourcemap: false` when unset, so there is nothing to turn on.
const turningSourceMapsOn = bundlerNames.filter((name) => name !== 'tsup');
const previousFetch = globalThis.fetch;

const project = () => {
	const directory = copyFixtureApp();
	directories.push(directory);

	return directory;
};

const outputFiles = (directory: string, extension: RegExp): string[] =>
	readdirSync(join(directory, 'dist'), { recursive: true, encoding: 'utf8' })
		.filter((file) => extension.test(file))
		.map((file) => readFileSync(join(directory, 'dist', file), 'utf8'));

afterAll(() => {
	globalThis.fetch = previousFetch;
	for (const directory of directories) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe('source maps', () => {
	test.each(
		turningSourceMapsOn,
	)('%s: turned on without the source code when unset', async (name) => {
		const log = spyOn(console, 'log');
		const directory = project();

		await bundlers[name](directory);

		const [map] = outputFiles(directory, /\.map$/).map((file) => JSON.parse(file));
		expect(map.sourcesContent?.filter(Boolean) ?? []).toEqual([]);
		expect(Object.values(map.x_rasputin_sources)).toContainEqual({
			packageName: '@shop/pricing',
			packageRelativePath: 'src/price.ts',
		});
		expect(log.mock.calls.flat()).toContainEqual(expect.stringContaining('source maps enabled'));
		// The per-module maps hold source code and must not end up in the bundle.
		expect(outputFiles(directory, /\.[cm]?js$/).join('')).not.toContain('sourceMappingURL=data:');
		log.mockRestore();
	});

	test('tsup: says how to turn them on when unset', async () => {
		const warn = spyOn(console, 'warn');
		const directory = project();

		await bundlers.tsup(directory);

		expect(outputFiles(directory, /\.map$/)).toEqual([]);
		expect(warn.mock.calls.flat()).toContainEqual(expect.stringContaining('source maps are off'));
		warn.mockRestore();
	});

	test.each(bundlerNames)('%s: left off when turned off', async (name) => {
		const directory = project();

		await bundlers[name](directory, { sourcemap: false });

		expect(outputFiles(directory, /\.map$/)).toEqual([]);
	});

	test.each(bundlerNames)('%s: keep the source code when turned on by the user', async (name) => {
		const directory = project();

		await bundlers[name](directory, { sourcemap: true });

		const [map] = outputFiles(directory, /\.map$/).map((file) => JSON.parse(file));
		expect(map.sourcesContent.filter(Boolean)).not.toEqual([]);
	});
});

describe('instrumentation manifest', () => {
	test.each([
		'rolldown',
		'esbuild',
		'tsup',
	] as const)('%s: uploads the source files of the app once per build', async (name) => {
		const uploads: string[] = [];
		// The server first gets a fingerprint, and asks for the manifest when it does not have it.
		globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
			if (String(input).endsWith('/preflight')) {
				return Response.json({ payload: { outcome: 'upload', uploadToken: 'token' } });
			}

			uploads.push(Buffer.from(init?.body as string).toString('utf8'));
			return Response.json({
				payload: { verification: { status: 'unavailable', verified: 0, unresolved: [] } },
			});
		}) as typeof fetch;

		await bundlers[name](project(), { projectApiKey: 'rp_sk_build_key' });

		expect(uploads).toHaveLength(1);
		expect(uploads[0]).toContain('@shop/pricing');
		expect(uploads[0]).toContain('src/orders.ts');
		globalThis.fetch = previousFetch;
	});
});
