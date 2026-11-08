import { createHash } from 'node:crypto';
import {
	encodeJsonRequestBody,
	INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
	type InstrumentationManifestContent,
	resolveEndpointUrls,
	uploadInstrumentationManifest,
} from '@rasputin-ai/core';
import type { TargetState } from './target-state';

type ClientDebugImage = { debugId: string; fileName: string; map: unknown };

type CaptureClass = 'full' | 'structure' | 'skip' | 'reactive-sparse';

type ClientArtifactFunction = {
	functionId: string;
	name: string;
	packageName: string | null;
	packageRelativePath: string | null;
	line: number | null;
	column: number | null;
	endLine: number | null;
	endColumn: number | null;
	params: unknown[];
	captureClass: CaptureClass;
	captureReason: string;
	moduleIndex?: number;
	planIndex?: number;
};

type ClientBuildArtifact = {
	schema_version: 1;
	buildId: string;
	functions: ClientArtifactFunction[];
	identities: Array<{
		compactId: string;
		functionId: string;
		moduleIndex: number;
		planIndex: number;
	}>;
	callSites: unknown[];
	debugImages: ClientDebugImage[];
};

const DEFAULT_API_URL = 'https://api.rasputinai.dev';

const contentHash = (value: unknown): string =>
	createHash('sha256').update(JSON.stringify(value)).digest('hex');

const projectApiKeyForUpload = (projectApiKey?: string): string =>
	(projectApiKey ?? process.env.RASPUTIN_PROJECT_API_KEY ?? '').trim();

const shouldSkipUpload = (key: string): boolean =>
	key.length === 0 || key.startsWith('rdn_') || key.includes('@');

const isCaptureClass = (value: string | undefined): value is CaptureClass =>
	value === 'full' || value === 'structure' || value === 'skip' || value === 'reactive-sparse';

const captureClassOf = (value: string | undefined): CaptureClass =>
	isCaptureClass(value) ? value : 'full';

const nullableCount = (value: number | null | undefined): number | null =>
	typeof value === 'number' && value > 0 ? value : null;

// Remapping only needs mappings, sources, and names. sourcesContent is the
// original files and is what made a production upload OOM the API.
const omitSourceMapSourcesContent = (map: unknown): unknown => {
	if (!map || typeof map !== 'object' || Array.isArray(map)) return map;
	if (!('sourcesContent' in map)) return map;
	const next = { ...map };
	Reflect.deleteProperty(next, 'sourcesContent');
	return next;
};

const packageNameOf = (plan: readonly unknown[]): string | null => {
	const value = plan[2];
	return typeof value === 'string' && value ? value : null;
};

const packagePathOf = (plan: readonly unknown[]): string | null => {
	const value = plan[3];
	return typeof value === 'string' && value ? value : null;
};

export const snapshotClientBuildArtifact = (
	state: TargetState,
	debugImages: ClientDebugImage[],
): ClientBuildArtifact => {
	const classified = new Map(
		[...state.functions.values()].map((fn) => [
			fn.functionId,
			{ captureClass: captureClassOf(fn.captureClass), captureReason: fn.captureReason ?? '' },
		]),
	);
	const indexed = new Map(state.identities.map((item) => [item.functionId, item] as const));
	const functions: ClientArtifactFunction[] = [];
	const callSites: unknown[] = [];
	for (const delta of state.deltas.values()) {
		for (const fn of delta.functions) {
			const match = classified.get(fn.functionId);
			const index = indexed.get(fn.functionId);
			functions.push({
				functionId: fn.functionId,
				name: fn.name,
				packageName: packageNameOf(fn.plan),
				packageRelativePath: packagePathOf(fn.plan),
				line: nullableCount(fn.startLine),
				column: fn.startColumn >= 0 ? fn.startColumn : null,
				endLine: nullableCount(fn.endLine),
				endColumn: fn.endColumn >= 0 ? fn.endColumn : null,
				params: fn.params,
				captureClass: match?.captureClass ?? 'full',
				captureReason: match?.captureReason || 'unclassified-default',
				...(index ? { moduleIndex: index.moduleIndex, planIndex: index.planIndex } : {}),
			});
		}
		for (const site of delta.callSites) {
			callSites.push({
				callerFunctionId: site.callerFunctionId,
				calleeName: site.calleeName,
				calleeText: site.calleeText,
				line: site.line,
				column: site.column,
				endLine: site.endLine,
				endColumn: site.endColumn,
				resultBinding: site.resultBinding,
			});
		}
	}
	return {
		schema_version: 1,
		buildId: state.buildId,
		functions,
		identities: state.identities.map((item) => ({
			compactId: item.compactId,
			functionId: item.functionId,
			moduleIndex: item.moduleIndex,
			planIndex: item.planIndex,
		})),
		callSites,
		debugImages: debugImages.map((image) => ({
			...image,
			map: omitSourceMapSourcesContent(image.map),
		})),
	};
};

const stableCallSiteId = (
	callerFunctionId: string,
	packageName: string,
	packageRelativePath: string,
	line: number,
	column: number,
): string =>
	`cs_${createHash('sha256')
		.update(['cs', callerFunctionId, packageName, packageRelativePath, line, column].join('\0'))
		.digest('base64url')
		.slice(0, 24)}`;

export const snapshotServerInstrumentationManifest = (
	state: TargetState,
): InstrumentationManifestContent => {
	const functions: InstrumentationManifestContent['functions'] = [];
	const callSites: InstrumentationManifestContent['callSites'] = [];
	const sourceByFunctionId = new Map<
		string,
		{ packageName: string | null; packageRelativePath: string }
	>();
	for (const delta of state.deltas.values()) {
		for (const fn of delta.functions) {
			const packageRelativePath = packagePathOf(fn.plan);
			if (!packageRelativePath) continue;
			if (!fn.metricsDeclaration) {
				throw new Error(`Missing function metrics declaration: ${fn.functionId}`);
			}

			const packageName = packageNameOf(fn.plan);
			sourceByFunctionId.set(fn.functionId, { packageName, packageRelativePath });
			functions.push({
				functionId: fn.functionId,
				source: {
					...(packageName ? { packageName } : {}),
					packageRelativePath,
				},
				name: fn.name,
				startLine: fn.startLine,
				startColumn: fn.startColumn,
				endLine: fn.endLine,
				endColumn: fn.endColumn,
				metricsDeclaration: fn.metricsDeclaration,
				...(fn.instrumented === false
					? { instrumented: false, ...(fn.skipReason ? { skipReason: fn.skipReason } : {}) }
					: {}),
			});
		}
	}
	for (const delta of state.deltas.values()) {
		for (const site of delta.callSites) {
			const source = sourceByFunctionId.get(site.callerFunctionId);
			if (!source) continue;
			callSites.push({
				id: stableCallSiteId(
					site.callerFunctionId,
					source.packageName ?? '',
					source.packageRelativePath,
					site.line,
					site.column,
				),
				callerFunctionId: site.callerFunctionId,
				calleeName: site.calleeName,
				calleeText: site.calleeText,
				line: site.line,
				column: site.column,
				endLine: site.endLine,
				endColumn: site.endColumn,
				resultBinding: site.resultBinding,
			});
		}
	}
	return {
		schema_version: INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
		functions,
		callSites,
	};
};

export const uploadClientBuildArtifact = async (input: {
	artifacts: ClientBuildArtifact;
	release: string;
	projectApiKey?: string;
	apiUrl?: string;
}): Promise<'uploaded' | 'duplicate' | 'conflict' | 'skipped' | 'failed'> => {
	const key = projectApiKeyForUpload(input.projectApiKey);
	if (shouldSkipUpload(key)) return 'skipped';
	const apiUrl = (input.apiUrl ?? process.env.RASPUTIN_API_URL ?? DEFAULT_API_URL).replace(
		/\/+$/,
		'',
	);
	try {
		const { body, gzip } = encodeJsonRequestBody({
			buildId: input.artifacts.buildId,
			release: input.release,
			contentHash: contentHash(input.artifacts),
			artifact: input.artifacts,
		});

		const response = await fetch(`${apiUrl}/browserArtifacts`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${key}`,
				'content-type': 'application/json',
				...(gzip ? { 'content-encoding': 'gzip' } : {}),
			},
			body,
		});
		if (response.status === 409) return 'conflict';
		if (response.status === 200 || response.status === 201) {
			const body: unknown = await response.json().catch(() => ({}));
			if (body && typeof body === 'object' && 'duplicate' in body && body.duplicate === true) {
				return 'duplicate';
			}
			return 'uploaded';
		}
		console.warn(
			`[rasputin] artifact upload failed (${response.status}); the build still succeeded`,
		);
		return 'failed';
	} catch {
		console.warn('[rasputin] artifact upload failed; the build still succeeded');
		return 'failed';
	}
};

export const uploadServerBuildManifest = async (input: {
	manifest: InstrumentationManifestContent;
	release: string;
	projectApiKey?: string;
	apiUrl?: string;
}): Promise<'uploaded' | 'skipped' | 'failed'> => {
	const key = projectApiKeyForUpload(input.projectApiKey);
	if (shouldSkipUpload(key)) return 'skipped';
	const { instrumentationManifestUrl } = resolveEndpointUrls(
		input.apiUrl ?? process.env.RASPUTIN_API_URL ?? DEFAULT_API_URL,
	);
	const result = await uploadInstrumentationManifest({
		url: instrumentationManifestUrl,
		projectApiKey: key,
		release: input.release,
		manifest: input.manifest,
		fetch: globalThis.fetch,
	});
	if (result.ok) return 'uploaded';
	console.warn('[rasputin] instrumentation manifest upload failed; the build still succeeded');
	return 'failed';
};
