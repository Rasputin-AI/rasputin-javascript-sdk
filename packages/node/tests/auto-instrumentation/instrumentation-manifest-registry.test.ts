import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import type { InstrumentationManifestDelta } from '@rasputin-ai/instrumentation';
import { encodeFunctionPlan } from '@rasputin-ai/recorder';
import {
	paramsForRuntimeFunction,
	recordInstrumentationManifestDelta,
	recordPrebuiltInstrumentationManifest,
	resetInstrumentationManifestRegistry,
	snapshotInstrumentationManifest,
} from '../../src/auto-instrumentation/instrumentation-manifest-registry';

afterEach(() => {
	resetInstrumentationManifestRegistry();
});

const functionDelta = (
	filePath: string,
	name: string,
	line: number,
	column: number,
): InstrumentationManifestDelta['functions'][number] => {
	const plan = encodeFunctionPlan({ filePath, name, line, column });
	return {
		plan,
		functionId: plan[0],
		filePath,
		name,
		startLine: line,
		startColumn: column,
		endLine: line + 4,
		endColumn: 2,
		params: [{ kind: 'identifier', name: 'id' }],
		paramNames: new Set(['id']),
		instrumented: true,
	};
};

describe('instrumentation manifest registry', () => {
	test('snapshots opaque IDs with package-relative source locators', () => {
		const filePath = resolve('packages/node/src/orders.ts');
		const fail = functionDelta(filePath, 'fail', 4, 19);
		recordInstrumentationManifestDelta(filePath, {
			functions: [fail],
			callSites: [
				{
					callerFunctionId: fail.functionId,
					calleeName: 'load',
					calleeText: 'load',
					filePath,
					line: 6,
					column: 2,
					endLine: 6,
					endColumn: 10,
					resultBinding: null,
					argIdentifiers: [{ index: 0, kind: 'identifier', name: 'id' }],
				},
			],
			destructures: [],
		});

		const snapshot = snapshotInstrumentationManifest();
		expect(snapshot?.schema_version).toBe(3);
		expect(snapshot?.functions).toHaveLength(1);
		expect(snapshot?.functions[0]).toMatchObject({
			functionId: expect.stringMatching(/^rf_/),
			source: {
				packageName: '@rasputin-ai/node',
				packageRelativePath: 'src/orders.ts',
			},
			name: 'fail',
		});
		expect(snapshot?.callSites[0]).toMatchObject({
			id: expect.stringMatching(/^cs_/),
			callerFunctionId: snapshot?.functions[0]?.functionId,
			calleeName: 'load',
		});
	});

	test('later transforms of the same file replace the previous delta', () => {
		const filePath = resolve('packages/node/src/a.ts');
		recordInstrumentationManifestDelta(filePath, {
			functions: [functionDelta(filePath, 'old', 1, 1)],
			callSites: [],
			destructures: [],
		});
		recordInstrumentationManifestDelta(filePath, {
			functions: [functionDelta(filePath, 'next', 2, 1)],
			callSites: [],
			destructures: [],
		});

		expect(snapshotInstrumentationManifest()?.functions.map((fn) => fn.name)).toEqual(['next']);
	});

	test('returns a prebuilt build-time manifest when no runtime deltas exist', () => {
		recordPrebuiltInstrumentationManifest({
			schema_version: 3,
			functions: [
				{
					functionId: 'rf_prebuilt',
					source: { packageRelativePath: 'src/app.ts', line: 1, column: 1 },
					name: 'handle',
					startLine: 1,
					startColumn: 1,
					endLine: 4,
					endColumn: 2,
				},
			],
			callSites: [],
		});

		expect(snapshotInstrumentationManifest()?.functions[0]?.functionId).toBe('rf_prebuilt');
	});

	test('looks up Node params from the registry for recordings', () => {
		const filePath = resolve('packages/node/src/orders.ts');
		const fail = functionDelta(filePath, 'fail', 4, 19);
		recordInstrumentationManifestDelta(filePath, {
			functions: [fail],
			callSites: [],
			destructures: [],
		});
		expect(paramsForRuntimeFunction(fail.functionId)).toEqual([{ kind: 'identifier', name: 'id' }]);
	});
});
