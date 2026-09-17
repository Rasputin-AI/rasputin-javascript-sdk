import { afterEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	isLoadedApplicationSource,
	loadSourceForInstrumentation,
} from '../../src/auto-instrumentation/bun-plugin';
import { resetInstrumentationManifestRegistry } from '../../src/auto-instrumentation/instrumentation-manifest-registry';
import { sdkPackageScopeRootFrom } from '../../src/auto-instrumentation/sdk-source-boundary';
import { isApplicationSource } from '../../src/auto-instrumentation/source-classification';

const fixturesRoot = import.meta.dir;
const srcAutoInstrumentationRoot = resolve(import.meta.dir, '../../src/auto-instrumentation');
const sdkRoot = resolve(import.meta.dir, '../../..');
const syntheticWorkspace = join(sdkRoot, '__test-workspace__');
const externalWorkspace = join(tmpdir(), 'rasputin-sdk-test-consumer');

describe('loaded source classification', () => {
	afterEach(() => {
		resetInstrumentationManifestRegistry();
	});
	test('includes loaded workspace source outside the process application directory', () => {
		const repoRoot = syntheticWorkspace;
		const apiDirectory = join(repoRoot, 'apps/api');
		const databaseService = join(repoRoot, 'packages/db/src/company-wallets.ts');

		expect(databaseService.startsWith(apiDirectory)).toBeFalse();
		expect(isLoadedApplicationSource(databaseService)).toBeTrue();
	});

	test('delegates dependencies and generated output to Bun', () => {
		const repoRoot = syntheticWorkspace;
		expect(isLoadedApplicationSource(join(repoRoot, 'node_modules/library/index.ts'))).toBeFalse();
		expect(isLoadedApplicationSource(join(repoRoot, 'dist/index.js'))).toBeFalse();
		expect(isLoadedApplicationSource(join(repoRoot, 'generated/schema.ts'))).toBeFalse();
		expect(isLoadedApplicationSource(join(repoRoot, '.next/server/route.js'))).toBeFalse();
	});

	test('supports an explicit source boundary without inferring one', () => {
		const sourceRoot = join(syntheticWorkspace, 'apps/api');
		expect(
			isLoadedApplicationSource(join(sourceRoot, 'src/app.ts'), { rootDir: sourceRoot }),
		).toBeTrue();
		expect(
			isLoadedApplicationSource(join(syntheticWorkspace, 'packages/db/src/service.ts'), {
				rootDir: sourceRoot,
			}),
		).toBeFalse();
	});

	test('excludes physical SDK source roots while retaining external workspace application source', () => {
		const sdkRecorder = join(sdkRoot, 'node/src/execution-recorder/execution-recorder.ts');
		const linkedApplication = join(externalWorkspace, 'packages/db/src/service.ts');
		const options = { excludedRoots: [sdkRoot] };

		expect(isLoadedApplicationSource(sdkRecorder, options)).toBeFalse();
		expect(isLoadedApplicationSource(linkedApplication, options)).toBeTrue();
	});

	test('excludes SDK dist when Node would otherwise instrument linked build output', () => {
		const options = { includeBuildOutput: true, excludedRoots: [sdkRoot] };

		expect(isApplicationSource(join(sdkRoot, 'node/dist/index.js'), options)).toBeFalse();
		expect(isApplicationSource(join(externalWorkspace, 'dist/app.js'), options)).toBeTrue();
	});

	test('finds the same SDK scope boundary from source and built instrument entry locations', () => {
		const bunSource = new URL('../../src/instrument/bun.ts', import.meta.url).href;
		const bunBuilt = new URL('../../dist/instrument/bun.js', import.meta.url).href;
		const nodeSource = new URL('../../src/instrument/node.ts', import.meta.url).href;
		const nodeBuilt = new URL('../../dist/instrument/node.js', import.meta.url).href;

		expect(sdkPackageScopeRootFrom(bunSource)).toBe(sdkRoot);
		expect(sdkPackageScopeRootFrom(bunBuilt)).toBe(sdkRoot);
		expect(sdkPackageScopeRootFrom(nodeSource)).toBe(sdkRoot);
		expect(sdkPackageScopeRootFrom(nodeBuilt)).toBe(sdkRoot);
	});

	test('returns unchanged source objects for matched files that are excluded', async () => {
		const generatedFile = join(fixturesRoot, 'fixtures/generated/example.ts');
		const original = await readFile(generatedFile, 'utf8');
		const result = await loadSourceForInstrumentation(generatedFile);

		expect(result).toEqual({ contents: original, loader: 'ts', transformed: false });
	});

	test('reports transformation only when function hooks were actually injected', async () => {
		const fixture = join(fixturesRoot, 'fixtures/basic.ts');
		const result = await loadSourceForInstrumentation(fixture);

		expect(result.transformed).toBeTrue();
		expect(result.contents).toContain('__rasputinRun__');
	});

	test('does not rewrite SDK source under excludedRoots', async () => {
		const sdkFile = join(srcAutoInstrumentationRoot, 'sdk-source-boundary.ts');
		const original = await readFile(sdkFile, 'utf8');
		const instrumented = await loadSourceForInstrumentation(sdkFile);
		const skipped = await loadSourceForInstrumentation(sdkFile, {
			excludedRoots: [sdkRoot],
		});

		expect(instrumented.transformed).toBeTrue();
		expect(skipped).toEqual({ contents: original, loader: 'ts', transformed: false });
	});
});
