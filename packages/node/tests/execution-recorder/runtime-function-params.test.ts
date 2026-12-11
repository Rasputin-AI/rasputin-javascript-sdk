import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { encodeFunctionPlan } from '@rasputin-ai/recorder';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';

describe('runtime function params', () => {
	test('a recording definition takes its parameter names from the function plan', () => {
		const plan = encodeFunctionPlan({
			filePath: resolve('packages/node/src/orders.ts'),
			name: 'fail',
			line: 4,
			column: 19,
			params: [{ kind: 'identifier', name: 'id' }],
		});

		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const prepared = execution.prepareFunctionPlans([plan]);

		expect(prepared[0]?.definition.params).toEqual([{ kind: 'identifier', name: 'id' }]);
	});
});
