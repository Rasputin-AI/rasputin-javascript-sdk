export {
	collectCallSite,
	collectFunctionParams,
	collectParamDestructure,
	mappedLocation,
} from './collect-instrumentation-delta';
export type { Edit } from './edits';
export { applyEdits, compareEdits, uniqueName, wrap } from './edits';
export type { ExactTransformMap } from './exact-transform-map';
export { exactTransformMap } from './exact-transform-map';
export {
	FUNCTION_METRIC_DECLARATION_PENDING,
	FUNCTION_METRIC_DECLARATION_REGISTER,
	withFunctionMetricDeclarationRegistration,
} from './function-metric-declaration-registration';
export type {
	InstrumentationManifestDelta,
	RawManifestCallSite,
	RawManifestDestructure,
	RawManifestFunction,
} from './instrumentation-manifest-delta';
export { functionHasPreBodyParameterEvaluation } from './parameter-initializer-may-run-code';
export { parseSource, peel, scriptKindFor } from './parse-source';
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
export { instrumentationTreesAreIsomorphic } from './verify-instrumentation-isomorphism';
export { transformedSourceIsInvalid } from './verify-transformed-source';
