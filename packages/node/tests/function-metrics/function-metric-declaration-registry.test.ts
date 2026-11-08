import { afterEach, describe, expect, test } from 'bun:test';
import { functionMetricsTraceDeclaration } from '@rasputin-ai/core';
import {
	functionMetricDeclarationFor,
	registerFunctionMetricDeclarations,
	resetFunctionMetricDeclarations,
} from '../../src/function-metrics/function-metric-declaration-registry';

const SLOT = Symbol.for('rasputin.functionMetrics.declarations.v1');

afterEach(() => {
	resetFunctionMetricDeclarations();
});

describe('function metric declaration registry', () => {
	test('stores declarations on globalThis so a second bundle copy can read them', () => {
		const declaration = functionMetricsTraceDeclaration({
			runtimeId: 'rf_shared',
		});
		const byRuntimeId = new Map([[declaration.runtime_id, declaration]]);
		Reflect.set(globalThis, SLOT, { byRuntimeId });

		expect(functionMetricDeclarationFor('rf_shared')).toEqual(declaration);
	});

	test('register writes through the same global map', () => {
		const declaration = functionMetricsTraceDeclaration({
			runtimeId: 'rf_written',
		});
		registerFunctionMetricDeclarations([declaration]);
		const stored = Reflect.get(globalThis, SLOT);
		expect(stored).toBeDefined();
		expect(functionMetricDeclarationFor('rf_written')).toEqual(declaration);
	});
});
