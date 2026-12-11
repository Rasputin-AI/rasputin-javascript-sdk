/** The plugin must not change what an app does, or fail a build that works without it. */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build as esbuild } from 'esbuild';
import { rolldown } from 'rolldown';
import { rasputin } from '../../src/bundler';
import { rasputin as rasputinEsbuild } from '../../src/bundler/esbuild';
import { bundlers, copyFixtureApp, entryOf } from './builds';

const SNIPPET = 'export const greet = () => "hello";\n';
const options = { release: 'abcdef0', projectApiKey: '' };
const bundlerNames = Object.keys(bundlers) as Array<keyof typeof bundlers>;
const directories: string[] = [];

const project = () => {
	const directory = copyFixtureApp();
	directories.push(directory);

	return directory;
};

const write = (directory: string, file: string, content: string) => {
	mkdirSync(join(directory, file, '..'), { recursive: true });
	writeFileSync(join(directory, file), content);
};

const outputOf = (directory: string) =>
	Bun.spawnSync(['node', entryOf(directory)], { cwd: directory }).stdout.toString();

/** An app that reads one of its own scripts as text, as is done to send it somewhere else. */
const snippetApp = () => {
	const directory = project();
	write(directory, 'src/snippet.js', SNIPPET);
	write(
		directory,
		'src/main.ts',
		"import snippet from './snippet.js';\nprocess.stdout.write(snippet);\n",
	);

	return directory;
};

/** A compiled package whose source map names a source that is not there, as in many images. */
const compiledPackageApp = () => {
	const directory = project();
	const map = { version: 3, sources: ['../src/gone.ts'], names: [], mappings: 'AAAA;AACA;AACA' };

	write(
		directory,
		'packages/legacy/dist/index.js',
		"export class Legacy {\n\tfind() { return 'found'; }\n}\n//# sourceMappingURL=index.js.map\n",
	);
	write(directory, 'packages/legacy/dist/index.js.map', JSON.stringify(map));
	write(
		directory,
		'src/main.ts',
		"import { Legacy } from '../packages/legacy/dist/index.js';\nprocess.stdout.write(new Legacy().find());\n",
	);

	return directory;
};

afterAll(() => {
	for (const directory of directories) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe('a script imported as text reaches the app unchanged', () => {
	test('esbuild', async () => {
		const directory = snippetApp();

		await esbuild({
			absWorkingDir: directory,
			entryPoints: ['src/main.ts'],
			outdir: 'dist',
			bundle: true,
			platform: 'node',
			format: 'esm',
			loader: { '.js': 'text' },
			plugins: [rasputinEsbuild(options)],
		});

		expect(outputOf(directory)).toBe(SNIPPET);
	});

	test('rolldown', async () => {
		const directory = snippetApp();

		const bundle = await rolldown({
			input: join(directory, 'src/main.ts'),
			cwd: directory,
			moduleTypes: { '.js': 'text' },
			plugins: [rasputin(options)],
		});
		await bundle.write({ dir: join(directory, 'dist') });
		await bundle.close();

		expect(outputOf(directory)).toBe(SNIPPET);
	});
});

describe('a compiled package that names sources it does not ship', () => {
	test.each(bundlerNames)('%s: still builds and runs', async (name) => {
		const directory = compiledPackageApp();

		await bundlers[name](directory, { sourcemap: true });

		expect(outputOf(directory)).toBe('found');
	});
});

describe('a build without a release', () => {
	test.each(bundlerNames)('%s: still succeeds', async (name) => {
		await bundlers[name](project(), { withoutRelease: true });
	});
});
