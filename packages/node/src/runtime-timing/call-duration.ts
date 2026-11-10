import type { DurationSampler } from './dynamic-duration-sampling';

type CallDurationPlan = {
	selected: boolean;
	measure: boolean;
};

export const planCallDuration = (
	sampler: DurationSampler | undefined,
	input: {
		forceMeasure: boolean;
		executionType: string | undefined;
		callerFunctionId: string;
		functionId: string;
	},
): CallDurationPlan => {
	if (!sampler) return { selected: true, measure: true };
	if (!input.executionType) return { selected: false, measure: input.forceMeasure };
	const selected = sampler.take(input.executionType, input.callerFunctionId, input.functionId);
	return { selected, measure: selected || input.forceMeasure };
};
