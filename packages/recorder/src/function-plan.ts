/**
 * Encode a file/name/line/column source into an EncodedFunctionPlan.
 *
 * Uses Node-capable core locators. Browser bundles must import
 * `@rasputin-ai/recorder/runtime` instead of this file.
 */
import {
	type RuntimeFunctionDefinition,
	runtimeFunctionId,
	sourceLocatorFromFile,
} from '@rasputin-ai/core';
import {
	type EncodedFunctionPlan,
	encodedPlanHasPreBodyParameterEvaluation,
} from './encoded-function-plan';

export type AutomaticFunctionSource = {
	filePath: string;
	name: string;
	line: number;
	column: number;
};

export const encodeFunctionPlan = (source: AutomaticFunctionSource): EncodedFunctionPlan => {
	const locator = sourceLocatorFromFile(source.filePath);
	const definition = {
		name: source.name,
		...(locator ? { source: { ...locator, line: source.line, column: source.column } } : {}),
	};
	return [
		runtimeFunctionId(definition),
		source.name,
		locator?.packageName ?? null,
		locator?.packageRelativePath ?? null,
		source.line,
		source.column,
	];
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
	return {
		functionId,
		name,
		...(source ? { source } : {}),
		...(encodedPlanHasPreBodyParameterEvaluation(plan)
			? { parentAttribution: 'pre_body_parameter_evaluation' as const }
			: {}),
	};
};
