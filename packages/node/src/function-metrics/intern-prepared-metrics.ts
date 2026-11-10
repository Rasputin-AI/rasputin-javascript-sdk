import {
	type FunctionMetricsDeclaration,
	functionMetricsTraceDeclaration,
} from '@rasputin-ai/core';
import type { PreparedFunctionPlan } from '../execution-recorder/function-plan';
import { functionMetricDeclarationFor } from './function-metric-declaration-registry';
import type { FunctionMetricsCollector } from './function-metrics-collector';

export const declarationForPreparedPlan = (
	plan: PreparedFunctionPlan,
): FunctionMetricsDeclaration | undefined => {
	if (plan.excluded) return undefined;

	const declaration =
		plan.metricsDeclaration ??
		functionMetricDeclarationFor(plan.functionId) ??
		functionMetricsTraceDeclaration({
			runtimeId: plan.functionId,
		});

	plan.metricsDeclaration = declaration;
	return declaration;
};

export const internPreparedMetrics = (
	collector: FunctionMetricsCollector,
	plan: PreparedFunctionPlan,
): number | undefined => {
	if (plan.excluded) return undefined;
	if (plan.metricsHandle !== undefined) return plan.metricsHandle;

	const declaration = declarationForPreparedPlan(plan);
	const handle = collector.internDeclaration(declaration);
	if (handle !== undefined) plan.metricsHandle = handle;
	return handle;
};
