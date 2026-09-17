import type {
	ExecutionMetadata,
	ExecutionScope,
} from '../src/execution-recorder/execution-recorder-types';

type ScopedExecution = {
	createScope: (metadata: ExecutionMetadata) => ExecutionScope;
};

export const runScoped = <T>(
	execution: ScopedExecution,
	metadata: ExecutionMetadata,
	callback: () => T,
): T => {
	const scope = execution.createScope(metadata);
	try {
		const result = scope.run(callback);
		if (result instanceof Promise) {
			return result.then(
				(value) => {
					scope.finish();
					return value;
				},
				(error: unknown) => {
					scope.associateError(error);
					scope.finish();
					throw error;
				},
			) as T;
		}
		scope.finish();
		return result;
	} catch (error) {
		scope.associateError(error);
		scope.finish();
		throw error;
	}
};
