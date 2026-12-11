/**
 * Compact on-the-wire function plan tuple.
 *
 * Browser emit may ship empty plans and resolve names from build identities.
 * Path and position fields stay available for Node and for artifacts.
 */
import type { InstrumentationParamBinding } from '@rasputin-ai/core';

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
	params?: InstrumentationParamBinding[],
];

const OMIT_CALL_VALUES = 6;
const PRE_BODY_PARAMETER_EVALUATION = 7;
const PARAMS = 10;

const withElement = (
	plan: EncodedFunctionPlan,
	index: number,
	value: unknown,
): EncodedFunctionPlan => {
	const next: unknown[] = [...plan];
	next[index] = value;

	return next as unknown as EncodedFunctionPlan;
};

export const encodedPlanOmitsCallValues = (plan: EncodedFunctionPlan): boolean =>
	plan[OMIT_CALL_VALUES] === 1;

export const encodedPlanHasPreBodyParameterEvaluation = (plan: EncodedFunctionPlan): boolean =>
	plan[PRE_BODY_PARAMETER_EVALUATION] === 1;

export const encodedPlanSkipsEvents = (plan: EncodedFunctionPlan): boolean => plan[8] === 1;

export const encodedPlanIsReactiveSparse = (plan: EncodedFunctionPlan): boolean => plan[9] === 1;

export const encodedPlanParams = (
	plan: EncodedFunctionPlan,
): InstrumentationParamBinding[] | undefined => plan[PARAMS] ?? undefined;

export const withOmittedCallValues = (plan: EncodedFunctionPlan): EncodedFunctionPlan =>
	withElement(plan, OMIT_CALL_VALUES, 1);

export const withPreBodyParameterEvaluation = (plan: EncodedFunctionPlan): EncodedFunctionPlan =>
	withElement(plan, PRE_BODY_PARAMETER_EVALUATION, 1);

export const withParams = (
	plan: EncodedFunctionPlan,
	params: InstrumentationParamBinding[],
): EncodedFunctionPlan => withElement(plan, PARAMS, params);

export const compactRuntimeFunctionId = (moduleIndex: number, planIndex: number): string =>
	`${moduleIndex}.${planIndex}`;
