import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { encodeFunctionPlan } from '@rasputin-ai/recorder';
import {
	recordInstrumentationManifestDelta,
	resetInstrumentationManifestRegistry,
} from '../../src/auto-instrumentation/instrumentation-manifest-registry';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';

afterEach(() => {
	resetInstrumentationManifestRegistry();
});

describe('runtime function params', () => {
	test('prepareFunctionPlans copies registry params onto the recording definition', () => {
		const filePath = resolve('packages/node/src/orders.ts');
		const plan = encodeFunctionPlan({ filePath, name: 'fail', line: 4, column: 19 });
		recordInstrumentationManifestDelta(filePath, {
			functions: [
				{
					plan,
					functionId: plan[0],
					filePath,
					name: 'fail',
					startLine: 4,
					startColumn: 19,
					endLine: 8,
					endColumn: 2,
					params: [{ kind: 'identifier', name: 'id' }],
					paramNames: new Set(['id']),
					instrumented: true,
				},
			],
			callSites: [],
			destructures: [],
		});

		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const prepared = execution.prepareFunctionPlans([plan]);
		expect(prepared[0]?.definition.params).toEqual([{ kind: 'identifier', name: 'id' }]);
	});
});
