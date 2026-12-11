#!/usr/bin/env node
/** Build-time Rasputin instrumentation for compiled unbundled JavaScript. */
import { instrumentCompiledDirectory } from '../auto-instrumentation/instrument-compiled-esm';
import { sdkPackageScopeRootFrom } from '../auto-instrumentation/sdk-source-boundary';

const printUsage = () => {
	console.error('Usage: rasputin-instrument <input-dir> [--out <output-dir>] [--manifest <path>]');
};

const parseArgs = (argv: string[]) => {
	const inputDir = argv.find((argument) => !argument.startsWith('--'));
	const option = (name: string) => {
		const index = argv.indexOf(name);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	return {
		inputDir,
		outputDir: option('--out'),
		manifestPath: option('--manifest'),
	};
};

const args = parseArgs(process.argv.slice(2));
if (!args.inputDir) {
	printUsage();
	process.exit(1);
}

const result = instrumentCompiledDirectory({
	inputDir: args.inputDir,
	outputDir: args.outputDir,
	manifestPath: args.manifestPath,
	excludedRoots: [sdkPackageScopeRootFrom(import.meta.url)],
});

console.info(
	`[rasputin] instrumented ${result.transformedFiles.length} file${result.transformedFiles.length === 1 ? '' : 's'}`,
);
if (result.manifest) {
	console.info(`[rasputin] wrote ${result.manifestPath}`);
}
