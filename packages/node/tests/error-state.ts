import type { ErrorObservation } from '@rasputin-ai/core';
import type { ExecutionState } from '../src/execution-recorder/execution-recorder-types';

type Runtime = {
	getErrorState: (observation: ErrorObservation) => ExecutionState | undefined;
};

const scopedObservations = new WeakMap<object, WeakMap<object, ErrorObservation>>();

export const registerScopedObservation = (
	runtime: object,
	error: unknown,
	observation: ErrorObservation,
) => {
	if ((typeof error !== 'object' && typeof error !== 'function') || error === null) return;
	let byError = scopedObservations.get(runtime);
	if (!byError) {
		byError = new WeakMap();
		scopedObservations.set(runtime, byError);
	}
	byError.set(error, observation);
};

export const errorState = (runtime: Runtime, error: unknown): ExecutionState | undefined => {
	if ((typeof error !== 'object' && typeof error !== 'function') || error === null) {
		return undefined;
	}
	const observation = scopedObservations.get(runtime)?.get(error);
	return observation ? runtime.getErrorState(observation) : undefined;
};

export const observeState = (
	scope: { observeError: (error: unknown) => ErrorObservation },
	runtime: Runtime,
	error: unknown,
): ExecutionState | undefined => {
	const observation = scope.observeError(error);
	registerScopedObservation(runtime, error, observation);
	return runtime.getErrorState(observation);
};
