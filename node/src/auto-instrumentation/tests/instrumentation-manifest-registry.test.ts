import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { encodeAutomaticFunctionSource } from '../../execution-recorder/automatic-runtime';
import {
	recordInstrumentationManifestDelta,
	resetInstrumentationManifestRegistry,
	snapshotInstrumentationManifest,
} from '../instrumentation-manifest-registry';

afterEach(() => {
	resetInstrumentationManifestRegistry();
});

describe('instrumentation manifest registry', () => {
	test('snapshots opaque IDs with package-relative source locators', () => {
		const filePath = resolve('node/src/orders.ts');
		recordInstrumentationManifestDelta(filePath, {
			functions: [
				{
					sourceToken: encodeAutomaticFunctionSource({
						filePath,
						name: 'fail',
						line: 4,
						column: 19,
					}),
					filePath,
					name: 'fail',
					startLine: 4,
					startColumn: 19,
					endLine: 8,
					endColumn: 2,
					params: [{ kind: 'identifier', name: 'id' }],
					paramNames: new Set(['id']),
				},
			],
			callSites: [
				{
					callerSourceToken: encodeAutomaticFunctionSource({
						filePath,
						name: 'fail',
						line: 4,
						column: 19,
					}),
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
		expect(snapshot?.schema_version).toBe(2);
		expect(snapshot?.functions).toHaveLength(1);
		expect(snapshot?.functions[0]).toMatchObject({
			functionId: expect.stringMatching(/^rf_/),
			source: {
				packageName: '@rasputin-ai/node',
				packageRelativePath: 'src/orders.ts',
				line: 4,
				column: 19,
			},
			name: 'fail',
		});
		expect(snapshot?.callSites[0]).toMatchObject({
			id: expect.stringMatching(/^cs_/),
			callerFunctionId: snapshot?.functions[0]?.functionId,
			source: {
				packageName: '@rasputin-ai/node',
				packageRelativePath: 'src/orders.ts',
			},
			calleeName: 'load',
		});
	});

	test('later transforms of the same file replace the previous delta', () => {
		const filePath = resolve('node/src/a.ts');
		recordInstrumentationManifestDelta(filePath, {
			functions: [
				{
					sourceToken: encodeAutomaticFunctionSource({
						filePath,
						name: 'old',
						line: 1,
						column: 1,
					}),
					filePath,
					name: 'old',
					startLine: 1,
					startColumn: 1,
					endLine: 1,
					endColumn: 10,
					params: [],
					paramNames: new Set(),
				},
			],
			callSites: [],
			destructures: [],
		});
		recordInstrumentationManifestDelta(filePath, {
			functions: [
				{
					sourceToken: encodeAutomaticFunctionSource({
						filePath,
						name: 'next',
						line: 2,
						column: 1,
					}),
					filePath,
					name: 'next',
					startLine: 2,
					startColumn: 1,
					endLine: 2,
					endColumn: 10,
					params: [],
					paramNames: new Set(),
				},
			],
			callSites: [],
			destructures: [],
		});

		expect(snapshotInstrumentationManifest()?.functions.map((fn) => fn.name)).toEqual(['next']);
	});
});
