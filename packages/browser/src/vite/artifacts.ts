/**
 * Local build artifacts written next to the Vite output.
 *
 * Owns stable function identity, paths, and debug images. The shipped
 * production bundle only receives compact indices.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstrumentationArgIdentifier, InstrumentationParamBinding } from '@rasputin-ai/core';
import type { CaptureClass, ExpressionSite } from '@rasputin-ai/instrumentation';

export type ManifestFunction = {
	functionId: string;
	name: string;
	packageName: string | null;
	packageRelativePath: string | null;
	repositoryPath?: string;
	line: number | null;
	column: number | null;
	endLine: number | null;
	endColumn: number | null;
	params: InstrumentationParamBinding[];
	filePath: string;
	captureClass: CaptureClass;
	captureReason: string;
	/** Build-local Vite module ordinal. Meaningful only under this artifact's buildId. */
	moduleIndex?: number;
	/** Build-local plan ordinal within that module. */
	planIndex?: number;
	/** Build-local observe/reactive site id. */
	siteId?: number;
};

export type ArtifactCallSite = {
	callerFunctionId: string;
	calleeName: string;
	calleeText: string;
	packageName: string | null;
	packageRelativePath: string | null;
	repositoryPath?: string;
	line: number;
	column: number;
	endLine: number;
	endColumn: number;
	resultBinding: string | null;
	argIdentifiers: InstrumentationArgIdentifier[];
};

export type ArtifactDestructure = {
	callerFunctionId: string;
	sourceParam: string;
	packageName: string | null;
	packageRelativePath: string | null;
	repositoryPath?: string;
	line: number;
	column: number;
	binding: InstrumentationParamBinding;
};

export type ArtifactIdentity = {
	/** Build-local `moduleIndex.planIndex`. Source-stable id is `functionId` (`rf_*`). */
	compactId: string;
	functionId: string;
	name: string;
	captureClass: CaptureClass;
	packageRelativePath: string | null;
	line: number | null;
	column: number | null;
	siteId?: number;
	moduleIndex: number;
	planIndex: number;
};

type DebugImage = {
	debugId: string;
	fileName: string;
	map: unknown;
};

export type ClassificationReport = {
	full: number;
	structure: number;
	skip: number;
	reactiveSparse: number;
	expressionSites: number;
};

export type ProvenanceBuildStats = {
	modules: number;
	functionWraps: number;
	awaitWraps: number;
	callWraps: number;
	skippedComplexCall: number;
	n: number;
	p: number;
	a: number;
	m: number;
};

export type LocalArtifacts = {
	schema_version: 1;
	/** Exact browser compilation identity. Namespace for compact module indices. */
	buildId: string;
	functions: ManifestFunction[];
	identities: ArtifactIdentity[];
	callSites: ArtifactCallSite[];
	destructures: ArtifactDestructure[];
	expressionSites: ExpressionSite[];
	classification: ClassificationReport;
	debugImages: DebugImage[];
	verificationFailed: string[];
	provenance?: ProvenanceBuildStats;
};

export const contentDebugId = (source: string): string => {
	const hex = createHash('sha256').update(source).digest('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

export const contentHash = (value: unknown): string =>
	createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Remapping only needs mappings, sources, and names. sourcesContent is the
// original files and is what made a production upload OOM the API.
export const omitSourceMapSourcesContent = (map: unknown): unknown => {
	if (!map || typeof map !== 'object' || Array.isArray(map)) return map;
	if (!('sourcesContent' in map)) return map;
	const next = { ...map };
	Reflect.deleteProperty(next, 'sourcesContent');
	return next;
};

export const summarizeClassification = (
	functions: ManifestFunction[],
	expressionSites: ExpressionSite[],
): ClassificationReport => {
	const counts: ClassificationReport = {
		full: 0,
		structure: 0,
		skip: 0,
		reactiveSparse: 0,
		expressionSites: expressionSites.length,
	};
	for (const fn of functions) {
		if (fn.captureClass === 'structure') counts.structure += 1;
		else if (fn.captureClass === 'skip') counts.skip += 1;
		else if (fn.captureClass === 'reactive-sparse') counts.reactiveSparse += 1;
		else counts.full += 1;
	}
	return counts;
};

export const toBrowserArtifact = (artifacts: LocalArtifacts) => ({
	schema_version: artifacts.schema_version,
	buildId: artifacts.buildId,
	functions: artifacts.functions.map((fn) => {
		const { filePath: _filePath, ...rest } = fn;
		return rest;
	}),
	identities: artifacts.identities.map((identity) => ({
		compactId: identity.compactId,
		functionId: identity.functionId,
		moduleIndex: identity.moduleIndex,
		planIndex: identity.planIndex,
	})),
	callSites: artifacts.callSites.map((site) => ({
		callerFunctionId: site.callerFunctionId,
		calleeName: site.calleeName,
		calleeText: site.calleeText,
		line: site.line,
		column: site.column,
		endLine: site.endLine,
		endColumn: site.endColumn,
		resultBinding: site.resultBinding,
	})),
	debugImages: artifacts.debugImages,
	...(artifacts.provenance ? { provenance: artifacts.provenance } : {}),
});

export const writeLocalArtifacts = (directory: string, artifacts: LocalArtifacts) => {
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, 'artifacts.json'), `${JSON.stringify(artifacts, null, '\t')}\n`);
	writeFileSync(
		join(directory, 'classification.json'),
		`${JSON.stringify(
			{
				...artifacts.classification,
				functions: artifacts.functions.map((fn) => ({
					functionId: fn.functionId,
					name: fn.name,
					captureClass: fn.captureClass,
					captureReason: fn.captureReason,
					filePath: fn.filePath,
					line: fn.line,
					column: fn.column,
				})),
				expressionSites: artifacts.expressionSites,
			},
			null,
			'\t',
		)}\n`,
	);
};
