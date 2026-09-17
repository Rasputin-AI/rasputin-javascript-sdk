/**
 * Browser compiler pipeline: parse once, collect one edit model, apply, verify
 * the final shipped source, then emit an exact map and manifest delta.
 *
 * Verification failure returns the original customer source. Node emit is not
 * handled here.
 */
import { basename } from 'node:path';
import { type BrowserIdentity, collectBrowserFunctionEdits } from './browser-function-edits';
import type { FunctionClassification } from './classify-function';
import { classifyFunctions } from './classify-function';
import type { CompilerPolicy } from './compiler-policy';
import { applyEdits } from './edits';
import { type ExactTransformMap, exactTransformMap } from './exact-transform-map';
import type { InstrumentationManifestDelta } from './instrumentation-manifest-delta';
import { collectJsonProducerEdits } from './json-producer-sites';
import { collectLiteralSiteEdits } from './literal-sites';
import { collectObserveSiteEdits, type ExpressionSite } from './observe-sites';
import { parseSource } from './parse-source';
import { isSvelteCompiledPath } from './svelte-module-path';
import { type SourceLocationMapper, sourceIsRasputinInstrumented } from './transform-source';
import { browserInstrumentationIsSafe } from './verify-browser-source';

export type InstrumentedBrowserSource = {
	code: string;
	map?: ExactTransformMap;
	delta?: InstrumentationManifestDelta;
	classifications: FunctionClassification[];
	sites: ExpressionSite[];
	identities: BrowserIdentity[];
	verificationFailed?: boolean;
};

const refuse = (
	source: string,
	classifications: FunctionClassification[],
): InstrumentedBrowserSource => ({
	code: source,
	delta: { functions: [], callSites: [], destructures: [] },
	classifications,
	sites: [],
	identities: [],
	verificationFailed: true,
});

export const instrumentBrowserSource = (
	source: string,
	filePath: string,
	emitIds?: { value: number },
	reactiveIds?: { value: number },
	moduleIndex = 0,
	options?: {
		includePlans?: boolean;
		mapLocation?: SourceLocationMapper;
		policy?: CompilerPolicy;
	},
): InstrumentedBrowserSource => {
	if (isSvelteCompiledPath(filePath) && !options?.policy) {
		return {
			code: source,
			classifications: [],
			sites: [],
			identities: [],
			delta: { functions: [], callSites: [], destructures: [] },
		};
	}
	if (source.includes('@rasputin-ignore-file') || sourceIsRasputinInstrumented(source)) {
		return {
			code: source,
			classifications: [],
			sites: [],
			identities: [],
			delta: { functions: [], callSites: [], destructures: [], alreadyInstrumented: true },
		};
	}
	const sourceFile = parseSource(source, filePath);
	const classifications = classifyFunctions(
		source,
		filePath,
		options?.mapLocation,
		options?.policy,
	);
	const observe = collectObserveSiteEdits(
		source,
		filePath,
		{ classifications, emitIds },
		sourceFile,
	);
	const literals = collectLiteralSiteEdits(source, filePath, { classifications }, sourceFile);
	const json = collectJsonProducerEdits(source, filePath, sourceFile, {
		adoptCalls: true,
		policy: options?.policy,
	});
	const functions = collectBrowserFunctionEdits(
		source,
		sourceFile,
		classifications,
		moduleIndex,
		reactiveIds ?? { value: 1 },
		{
			observe: observe.sites.length > 0,
			struct: literals.edits.length > 0,
			includePlans: options?.includePlans === true,
			mapLocation: options?.mapLocation,
			policy: options?.policy,
		},
	);
	const edits = [...observe.edits, ...literals.edits, ...json.edits, ...functions.edits];
	if (edits.length === 0) {
		return {
			code: source,
			classifications,
			sites: [],
			identities: [],
			delta: functions.delta,
		};
	}
	const code = applyEdits(source, edits);
	if (!browserInstrumentationIsSafe(filePath, source, code)) {
		return refuse(source, classifications);
	}
	return {
		code,
		map: exactTransformMap(source, code, basename(filePath), edits),
		delta: functions.delta,
		classifications,
		sites: observe.sites,
		identities: functions.identities,
	};
};
