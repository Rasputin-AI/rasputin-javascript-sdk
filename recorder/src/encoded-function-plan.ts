/**
 * Compact on-the-wire function plan tuple.
 *
 * Browser emit may ship empty plans and resolve names from build identities.
 * Path and position fields stay available for Node and for artifacts.
 */
export type EncodedFunctionPlan = readonly [
	functionId: string,
	name: string,
	packageName: string | null,
	packageRelativePath: string | null,
	line: number | null,
	column: number | null,
	omitCallValues?: 1,
	preBodyParameterEvaluation?: 1,
	skipEvents?: 1,
	reactiveSparse?: 1,
];

export const encodedPlanOmitsCallValues = (plan: EncodedFunctionPlan): boolean => plan[6] === 1;

export const encodedPlanHasPreBodyParameterEvaluation = (plan: EncodedFunctionPlan): boolean =>
	plan[7] === 1;

export const encodedPlanSkipsEvents = (plan: EncodedFunctionPlan): boolean => plan[8] === 1;

export const encodedPlanIsReactiveSparse = (plan: EncodedFunctionPlan): boolean => plan[9] === 1;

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

export const compactRuntimeFunctionId = (moduleIndex: number, planIndex: number): string =>
	`${moduleIndex}.${planIndex}`;
