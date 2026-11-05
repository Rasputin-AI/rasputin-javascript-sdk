/**
 * Node-prepared function plan.
 *
 * Adds exclusion, byte estimates, and omit flags used by the ALS journal.
 * Encoding of the compact tuple lives in `@rasputin-ai/recorder`.
 */
import type { FunctionMetricsDeclaration, RuntimeFunctionDefinition } from '@rasputin-ai/core';

export type PreparedFunctionPlan = {
	runtimePlanId: number;
	definition: RuntimeFunctionDefinition;
	functionId: string;
	excluded: boolean;
	estimatedCallBytes: number;
	omitCallValues: boolean;
	disabled?: boolean;
	metricsDeclaration?: FunctionMetricsDeclaration;
	metricsHandle?: number;
};

const EVENT_PAIR_BASE_ESTIMATED_BYTES = 512;

export const estimatedCallBytesFor = (functionId: string): number =>
	EVENT_PAIR_BASE_ESTIMATED_BYTES + Buffer.byteLength(functionId, 'utf8') * 2;
