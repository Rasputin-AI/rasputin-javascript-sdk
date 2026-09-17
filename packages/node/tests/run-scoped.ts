import type {
	ExecutionMetadata,
	ExecutionScope,
} from '../src/execution-recorder/execution-recorder-types';
import { registerScopedObservation } from './error-state';

type ScopedExecution = {
	createScope: (metadata: ExecutionMetadata) => ExecutionScope;
};

export const runScoped = <T>(
	execution: ScopedExecution,
	metadata: ExecutionMetadata,
	callback: () => T,
): T => {
	const scope = execution.createScope(metadata);
	const remember = (error: unknown) => {
		try {
			const observation = scope.observeError(error);
			registerScopedObservation(execution, error, observation);
		} catch {
			// Observation is recorder bookkeeping.
		}
	};
	try {
		const result = scope.run(callback);
		if (result instanceof Promise) {
			return result.then(
				(value) => {
					scope.finish();
					return value;
				},
				(error: unknown) => {
					remember(error);
					scope.finish();
					throw error;
				},
			) as T;
		}
		scope.finish();
		return result;
	} catch (error) {
		remember(error);
		scope.finish();
		throw error;
	}
};
