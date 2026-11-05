import { describe, expect, test } from 'bun:test';
import { functionMetricsTraceDeclaration } from '@rasputin-ai/core';
import {
	FUNCTION_METRIC_DECLARATION_PENDING,
	FUNCTION_METRIC_DECLARATION_REGISTER,
	withFunctionMetricDeclarationRegistration,
} from '../src/function-metric-declaration-registration';

const declaration = functionMetricsTraceDeclaration({
	runtimeId: 'rf_one',
});

describe('function metric declaration registration snippet', () => {
	test('injects the pending buffer before a sourcemap comment', () => {
		const code = 'export const n = 1;\n//# sourceMappingURL=n.js.map\n';
		const next = withFunctionMetricDeclarationRegistration(code, [declaration]);
		expect(next.indexOf(FUNCTION_METRIC_DECLARATION_REGISTER)).toBeGreaterThan(-1);
		expect(next.indexOf(FUNCTION_METRIC_DECLARATION_PENDING)).toBeGreaterThan(-1);
		expect(next.endsWith('//# sourceMappingURL=n.js.map\n')).toBe(true);
	});

	test('is a no-op when there is nothing to persist', () => {
		expect(withFunctionMetricDeclarationRegistration('export const n = 1;\n', [])).toBe(
			'export const n = 1;\n',
		);
	});
});
