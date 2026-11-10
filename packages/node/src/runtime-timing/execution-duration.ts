import type { DurationSampler } from './dynamic-duration-sampling';

export const planExecutionDuration = (
	sampler: DurationSampler | undefined,
	executionType: string | undefined,
): { selected: boolean } => {
	if (!sampler) return { selected: true };
	if (!executionType) return { selected: false };
	return { selected: sampler.takeExecution(executionType) };
};
