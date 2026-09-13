import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';

const root = join(import.meta.dir, '..');

const jsSize = (directory: string) => {
	const assets = join(directory, 'assets');
	let raw = 0;
	let gzip = 0;
	for (const name of readdirSync(assets)) {
		if (!name.endsWith('.js')) continue;
		const bytes = readFileSync(join(assets, name));
		raw += bytes.byteLength;
		gzip += Bun.gzipSync(bytes).byteLength;
	}
	return { raw, gzip };
};

rmSync(join(root, 'dist'), { recursive: true, force: true });
rmSync(join(root, 'dist-plain'), { recursive: true, force: true });
rmSync(join(root, 'dist-dep-none'), { recursive: true, force: true });
rmSync(join(root, 'dist-dep-full'), { recursive: true, force: true });

const viteBuild = async (outDir: string, env: Record<string, string>) => {
	const started = performance.now();
	await $`bun --bun ./node_modules/vite/bin/vite.js build --outDir ${outDir}`.cwd(root).env({
		...process.env,
		...env,
	});
	return performance.now() - started;
};

// Vite on Node cannot resolve the production transform's extensionless TS imports.
const instrumentedMs = await viteBuild('dist', { RASPUTIN_DEPENDENCY_COVERAGE: 'provenance' });
console.log(`instrumented vite build: ${instrumentedMs.toFixed(0)} ms`);

const artifacts = (() => {
	try {
		const value: unknown = JSON.parse(
			readFileSync(join(root, '.rasputin', 'artifacts.json'), 'utf8'),
		);
		return value && typeof value === 'object' ? value : {};
	} catch {
		return {};
	}
})();

const noneMs = await viteBuild('dist-dep-none', { RASPUTIN_DEPENDENCY_COVERAGE: 'none' });
console.log(`no-dep-provenance vite build: ${noneMs.toFixed(0)} ms`);

const fullMs = await viteBuild('dist-dep-full', { RASPUTIN_DEPENDENCY_COVERAGE: 'full' });
console.log(`full-dep-tracing vite build: ${fullMs.toFixed(0)} ms`);

const plainMs = await viteBuild('dist-plain', { RASPUTIN_INSTRUMENT: '0' });
console.log(`plain vite build: ${plainMs.toFixed(0)} ms`);
console.log(`build-time delta: ${(instrumentedMs - plainMs).toFixed(0)} ms`);

const provenance =
	'provenance' in artifacts && artifacts.provenance && typeof artifacts.provenance === 'object'
		? artifacts.provenance
		: {};

const numberFrom = (value: object, key: string): number => {
	if (!(key in value)) return 0;
	const field = Reflect.get(value, key);
	return typeof field === 'number' ? field : 0;
};

const instrumented = jsSize(join(root, 'dist'));
const none = jsSize(join(root, 'dist-dep-none'));
const full = jsSize(join(root, 'dist-dep-full'));
const plain = jsSize(join(root, 'dist-plain'));
const measurements = {
	instrumentedBuildMs: Math.round(instrumentedMs),
	plainBuildMs: Math.round(plainMs),
	buildDeltaMs: Math.round(instrumentedMs - plainMs),
	instrumentedJsRaw: instrumented.raw,
	instrumentedJsGzip: instrumented.gzip,
	plainJsRaw: plain.raw,
	plainJsGzip: plain.gzip,
	gzipInflation: instrumented.gzip - plain.gzip,
	noneDepJsRaw: none.raw,
	noneDepJsGzip: none.gzip,
	noneDepBuildMs: Math.round(noneMs),
	fullDepJsRaw: full.raw,
	fullDepJsGzip: full.gzip,
	fullDepBuildMs: Math.round(fullMs),
	provenanceModules: numberFrom(provenance, 'modules'),
	provenanceFunctionWraps: numberFrom(provenance, 'functionWraps'),
	provenanceN: numberFrom(provenance, 'n'),
	provenanceP: numberFrom(provenance, 'p'),
	provenanceA: numberFrom(provenance, 'a'),
	provenanceM: numberFrom(provenance, 'm'),
	provenanceSkippedComplexCall: numberFrom(provenance, 'skippedComplexCall'),
};
mkdirSync(join(root, '.rasputin'), { recursive: true });
writeFileSync(
	join(root, '.rasputin', 'measurements.json'),
	`${JSON.stringify(measurements, null, '\t')}\n`,
);
// Playwright and identity tests serve `dist`. Later coverage builds overwrite
// artifacts.json; put the provenance snapshot back so compact ids match.
writeFileSync(
	join(root, '.rasputin', 'artifacts.json'),
	`${JSON.stringify(artifacts, null, '\t')}\n`,
);
console.log(`bundle gzip inflation: ${measurements.gzipInflation} bytes`);
