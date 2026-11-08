import { type FunctionIdentityDescriptor, functionIdentityKey } from './function-identity';
import { FUNCTION_IDENTITY_VERSION } from './function-metrics-limits';
import type { FunctionMetricsDeclaration } from './function-metrics-wire';

/**
 * Release-scoped identity when only a runtime id is known: manual trace(), or
 * instrumented code that never received a compile-time declaration.
 */
export const functionMetricsTraceDeclaration = (input: {
	runtimeId: string;
}): FunctionMetricsDeclaration => {
	const descriptor = {
		identity_version: FUNCTION_IDENTITY_VERSION,
		identity_kind: 'release_scoped' as const,
		declaration_id: input.runtimeId,
	} satisfies FunctionIdentityDescriptor;

	return {
		runtime_id: input.runtimeId,
		logical_key: functionIdentityKey(descriptor),
		identity_kind: 'release_scoped',
		descriptor,
		source_range: null,
		implementation_fingerprint: null,
	};
};
