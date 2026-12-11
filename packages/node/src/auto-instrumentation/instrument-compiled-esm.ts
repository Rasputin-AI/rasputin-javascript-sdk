/**
 * Transform compiled unbundled JavaScript at build time so production processes never load TypeScript
 * or the source transformer. Source maps keep function identities pointed at the original files.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
	hashInstrumentationManifest,
	type InstrumentationManifestContent,
} from '@rasputin-ai/core';
import {
	sourceIsRasputinInstrumented,
	transformSource,
	withFunctionMetricDeclarationRegistration,
} from '@rasputin-ai/instrumentation';
import {
	recordInstrumentationManifestDelta,
	resetInstrumentationManifestRegistry,
	snapshotInstrumentationManifest,
} from './instrumentation-manifest-registry';
import { isApplicationSource } from './source-classification';
import { createSourceMapLocationMapper, withInlineSourceMap } from './source-map-locations';

const compiledJavaScript = /\.[cm]?js$/i;

export type InstrumentCompiledDirectoryOptions = {
	inputDir: string;
	outputDir?: string;
	manifestPath?: string;
	excludedRoots?: readonly string[];
	sourceRoot?: string;
	sourceRoots?: Record<string, string>;
};

export type InstrumentCompiledDirectoryResult = {
	transformedFiles: string[];
	manifest: InstrumentationManifestContent | undefined;
	manifestPath: string;
};

const walkCompiledFiles = (directory: string): string[] => {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name === '.rasputin' || entry.name === '.git') {
			continue;
		}
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...walkCompiledFiles(path));
			continue;
		}
		if (compiledJavaScript.test(entry.name)) files.push(path);
	}
	return files;
};

const writeText = (path: string, contents: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
};

/** Instrument compiled unbundled ESM/CJS and emit the source manifest next to the output. */
export const instrumentCompiledDirectory = (
	options: InstrumentCompiledDirectoryOptions,
): InstrumentCompiledDirectoryResult => {
	const inputDir = resolve(options.inputDir);
	const outputDir = resolve(options.outputDir ?? inputDir);
	const manifestPath = resolve(
		options.manifestPath ?? join(outputDir, '.rasputin', 'instrumentation-manifest.json'),
	);
	const transformedFiles: string[] = [];
	resetInstrumentationManifestRegistry();

	for (const filePath of walkCompiledFiles(inputDir)) {
		if (
			!isApplicationSource(filePath, {
				includeBuildOutput: true,
				excludedRoots: options.excludedRoots,
			})
		) {
			continue;
		}

		const source = readFileSync(filePath, 'utf8');
		if (sourceIsRasputinInstrumented(source)) {
			const outputPath = join(outputDir, relative(inputDir, filePath));
			if (outputPath !== filePath) writeText(outputPath, source);
			continue;
		}

		// The rewritten file gets a new source map, which has to lead on to the original files.
		const mappedSource = withInlineSourceMap(source, filePath);

        const transformed = transformSource(mappedSource, {
			filePath,
			mapLocation: createSourceMapLocationMapper(filePath, mappedSource),
			functionMetrics: true,
			mapEveryToken: true,
		});

        if (!transformed) continue;

		const outputPath = join(outputDir, relative(inputDir, filePath));
		// Nothing to rewrite leaves the file as the compiler wrote it.
		let code = source;
		if (transformed.code !== mappedSource) code = transformed.code;

		writeText(
			outputPath,
			withFunctionMetricDeclarationRegistration(code, transformed.declarations),
		);
		recordInstrumentationManifestDelta(filePath, transformed.delta);
		transformedFiles.push(outputPath);
	}

	const manifest = snapshotInstrumentationManifest({
		sourceRoot: options.sourceRoot,
		sourceRoots: options.sourceRoots,
	});
	if (manifest) {
		writeText(manifestPath, `${JSON.stringify(manifest, null, '\t')}\n`);
		writeText(
			`${manifestPath.replace(/\.json$/i, '')}.hash`,
			`${hashInstrumentationManifest(manifest)}\n`,
		);
	}

	return { transformedFiles, manifest, manifestPath };
};
