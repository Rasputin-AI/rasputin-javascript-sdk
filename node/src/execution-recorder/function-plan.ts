import {
	type RuntimeFunctionDefinition,
	runtimeFunctionId,
	sourceLocatorFromFile,
} from '@rasputin-ai/core';

export type EncodedFunctionPlan = readonly [
	functionId: string,
	name: string,
	packageName: string | null,
	packageRelativePath: string | null,
	line: number | null,
	column: number | null,
	omitCallValues?: 1,
	preBodyParameterEvaluation?: 1,
];

export type PreparedFunctionPlan = {
	runtimePlanId: number;
	definition: RuntimeFunctionDefinition;
	functionId: string;
	excluded: boolean;
	estimatedCallBytes: number;
	omitCallValues: boolean;
	disabled?: boolean;
};

export const encodedPlanOmitsCallValues = (plan: EncodedFunctionPlan): boolean => plan[6] === 1;

const encodedPlanHasPreBodyParameterEvaluation = (plan: EncodedFunctionPlan): boolean =>
	plan[7] === 1;

export const withOmittedCallValues = (plan: EncodedFunctionPlan): EncodedFunctionPlan => [
	plan[0],
	plan[1],
	plan[2],
	plan[3],
	plan[4],
	plan[5],
	1,
	plan[7],
];

export const withPreBodyParameterEvaluation = (plan: EncodedFunctionPlan): EncodedFunctionPlan => [
	plan[0],
	plan[1],
	plan[2],
	plan[3],
	plan[4],
	plan[5],
	plan[6],
	1,
];

export type AutomaticFunctionSource = {
	filePath: string;
	name: string;
	line: number;
	column: number;
};

const EVENT_PAIR_BASE_ESTIMATED_BYTES = 512;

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

export const estimatedCallBytesFor = (functionId: string): number =>
	EVENT_PAIR_BASE_ESTIMATED_BYTES + Buffer.byteLength(functionId, 'utf8') * 2;
