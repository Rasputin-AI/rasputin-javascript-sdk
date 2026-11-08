/**
 * Transformed modules and RasputinInit can load through different bundled
 * package instances. Keep declarations on globalThis so intern can see them.
 */
import type { FunctionMetricsDeclaration } from '@rasputin-ai/core';

const REGISTRY_SYMBOL = Symbol.for('rasputin.functionMetrics.declarations.v1');

type FunctionMetricDeclarationRegistry = {
	byRuntimeId: Map<string, FunctionMetricsDeclaration>;
};

const getRegistry = (): FunctionMetricDeclarationRegistry => {
	const existing = Reflect.get(globalThis, REGISTRY_SYMBOL);
	if (typeof existing === 'object' && existing !== null) {
		const byRuntimeId = Reflect.get(existing, 'byRuntimeId');
		if (byRuntimeId instanceof Map) return { byRuntimeId };
	}

	const registry: FunctionMetricDeclarationRegistry = {
		byRuntimeId: new Map(),
	};
	Reflect.set(globalThis, REGISTRY_SYMBOL, registry);
	return registry;
};

export const registerFunctionMetricDeclarations = (
	declarations: readonly FunctionMetricsDeclaration[],
): void => {
	const { byRuntimeId } = getRegistry();
	for (const declaration of declarations) {
		if (byRuntimeId.has(declaration.runtime_id)) continue;
		byRuntimeId.set(declaration.runtime_id, declaration);
	}
};

export const functionMetricDeclarationFor = (
	runtimeId: string,
): FunctionMetricsDeclaration | undefined => getRegistry().byRuntimeId.get(runtimeId);

export const resetFunctionMetricDeclarations = (): void => {
	getRegistry().byRuntimeId.clear();
};
