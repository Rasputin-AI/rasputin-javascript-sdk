/**
 * Encode a file/name/line/column source into an EncodedFunctionPlan.
 *
 * Uses Node-capable core locators. Browser bundles must import
 * `@rasputin-ai/recorder/runtime` instead of this file.
 */
import {
	type InstrumentationParamBinding,
	type RuntimeFunctionDefinition,
	runtimeFunctionId,
	sourceLocatorFromFile,
} from '@rasputin-ai/core';
import {
	type EncodedFunctionPlan,
	encodedPlanHasPreBodyParameterEvaluation,
	encodedPlanParams,
	withParams,
} from './encoded-function-plan';

export type AutomaticFunctionSource = {
	filePath: string;
	name: string;
	line: number;
	column: number;
	/** Parameter names, carried in the plan so that build-time instrumented apps keep them. */
	params?: InstrumentationParamBinding[];
};

export const encodeFunctionPlan = (source: AutomaticFunctionSource): EncodedFunctionPlan => {
	const locator = sourceLocatorFromFile(source.filePath);

    const definition = {
		name: source.name,
		...(locator ? { source: { ...locator, line: source.line, column: source.column } } : {}),
	};

    const plan: EncodedFunctionPlan = [
		runtimeFunctionId(definition),
		source.name,
		locator?.packageName ?? null,
		locator?.packageRelativePath ?? null,
		source.line,
		source.column,
	];

	if (!source.params?.length) return plan;

	return withParams(plan, source.params);
};

export const definitionFromEncodedPlan = (plan: EncodedFunctionPlan): RuntimeFunctionDefinition => {
	const [functionId, name, packageName, packageRelativePath, line, column] = plan;
	const source = packageRelativePath
		? {
				...(packageName ? { packageName } : {}),
				packageRelativePath,
				...(line == null ? {} : { line }),
				...(column == null ? {} : { column }),
			}
		: undefined;

    const params = encodedPlanParams(plan);

	return {
		functionId,
		name,
		...(source ? { source } : {}),
		...(params ? { params } : {}),
		...(encodedPlanHasPreBodyParameterEvaluation(plan)
			? { parentAttribution: 'pre_body_parameter_evaluation' as const }
			: {}),
	};
};
