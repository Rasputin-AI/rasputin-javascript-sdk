export type { BrowserIdentity } from './browser-function-edits';
export type { FunctionClassification } from './classify-function';
export { classifyFunctions } from './classify-function';
export {
	collectCallSite,
	collectFunctionParams,
	collectParamDestructure,
	mappedLocation,
} from './collect-instrumentation-delta';
export type {
	CaptureClass,
	CompilerBodyFacts,
	CompilerFunctionDecision,
	CompilerFunctionRole,
	CompilerPolicy,
} from './compiler-policy';
export type { Edit } from './edits';
export { applyEdits, compareEdits, uniqueName, wrap } from './edits';
export type { ExactTransformMap } from './exact-transform-map';
export { exactTransformMap } from './exact-transform-map';
export {
	FUNCTION_METRIC_DECLARATION_PENDING,
	FUNCTION_METRIC_DECLARATION_REGISTER,
	withFunctionMetricDeclarationRegistration,
} from './function-metric-declaration-registration';
export type { InstrumentedBrowserSource } from './instrument-browser-source';
export { instrumentBrowserSource } from './instrument-browser-source';
export type { JsonProducerSource } from './instrument-json-producers';
export { instrumentJsonProducers } from './instrument-json-producers';
export type { ProvenanceSource } from './instrument-provenance-source';
export { instrumentProvenanceSource } from './instrument-provenance-source';
export type {
	InstrumentationManifestDelta,
	RawManifestCallSite,
	RawManifestDestructure,
	RawManifestFunction,
} from './instrumentation-manifest-delta';
export { collectLiteralSiteEdits } from './literal-sites';
export type { ExpressionSite, ExpressionSiteKind } from './observe-sites';
export { collectObserveSiteEdits, wrapExpressionSites } from './observe-sites';
export { functionHasPreBodyParameterEvaluation } from './parameter-initializer-may-run-code';
export { parseSource, peel, scriptKindFor } from './parse-source';
export type { DependencyCoverage, ModuleProvenanceCoverage } from './provenance-coverage';
export { coverageForModule } from './provenance-coverage';
export { createSourceMapLocationMapper } from './source-map-location';
export {
	decideAsyncInstrumentation,
	isAsyncFunctionLike,
	isAsyncGeneratorLike,
	isSyncGeneratorLike,
	knownSuspensionSyntaxKindNames,
	unexpectedSuspensionSyntaxKindNames,
} from './suspension-whitelist';
export { isSvelteCompiledPath } from './svelte-module-path';
export type {
	SourceLocation,
	SourceLocationMapper,
	TransformedSource,
	TransformFunctionDecision,
	TransformSourceOptions,
} from './transform-source';
export {
	RASPUTIN_INSTRUMENTATION_PREAMBLE,
	sourceIsRasputinInstrumented,
	transformSource,
} from './transform-source';
export { browserInstrumentationIsSafe } from './verify-browser-source';
export { instrumentationTreesAreIsomorphic } from './verify-instrumentation-isomorphism';
export { transformedSourceIsInvalid } from './verify-transformed-source';
