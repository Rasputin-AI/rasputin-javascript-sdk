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
];

export type PreparedFunctionPlan = {
	runtimePlanId: number;
	definition: RuntimeFunctionDefinition;
	functionId: string;
	excluded: boolean;
	estimatedCallBytes: number;
};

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
	};
};

export const estimatedCallBytesFor = (functionId: string): number =>
	EVENT_PAIR_BASE_ESTIMATED_BYTES + Buffer.byteLength(functionId, 'utf8') * 2;
