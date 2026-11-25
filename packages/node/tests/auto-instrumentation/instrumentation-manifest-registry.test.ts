import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { functionMetricsTraceDeclaration } from '@rasputin-ai/core';
import { type InstrumentationManifestDelta, transformSource } from '@rasputin-ai/instrumentation';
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
		metricsDeclaration: functionMetricsTraceDeclaration({ runtimeId: plan[0] }),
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
	test('snapshots a source inventory even when a function has no metrics declaration', () => {
		const filePath = resolve('packages/node/src/incomplete.ts');
		const fn = functionDelta(filePath, 'incomplete', 1, 1);
		delete fn.metricsDeclaration;
		recordInstrumentationManifestDelta(filePath, {
			functions: [fn],
			callSites: [],
			destructures: [],
		});
		expect(snapshotInstrumentationManifest()?.sources).toEqual([
			{
				packageName: '@rasputin-ai/node',
				packageRelativePath: 'src/incomplete.ts',
			},
		]);
	});

	test('deduplicates source files across prebuilt inventory and lazy modules', () => {
		const firstPath = resolve('packages/node/src/uncalled.ts');
		const first = transformSource('export function uncalled() { return 42; }', {
			filePath: firstPath,
			functionMetrics: true,
		});
		if (!first) throw new Error('missing transform');
		recordInstrumentationManifestDelta(firstPath, first.delta);
		const prebuilt = snapshotInstrumentationManifest();
		if (!prebuilt) throw new Error('missing manifest');
		expect(prebuilt.sources).toEqual([
			{
				packageName: '@rasputin-ai/node',
				packageRelativePath: 'src/uncalled.ts',
			},
		]);
		resetInstrumentationManifestRegistry();
		recordPrebuiltInstrumentationManifest(prebuilt);
		const lazyPath = resolve('packages/node/src/lazy.ts');
		const lazy = transformSource('export function lazy() { return 1; }', {
			filePath: lazyPath,
			functionMetrics: true,
		});
		if (!lazy) throw new Error('missing transform');
		recordInstrumentationManifestDelta(lazyPath, lazy.delta);
		const snapshot = snapshotInstrumentationManifest();
		expect(snapshot?.sources.map((source) => source.packageRelativePath).sort()).toEqual([
			'src/lazy.ts',
			'src/uncalled.ts',
		]);
	});

	test('snapshots package-relative source locators without call sites', () => {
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
		expect(snapshot?.schema_version).toBe(4);
		expect(snapshot?.sources).toEqual([
			{
				packageName: '@rasputin-ai/node',
				packageRelativePath: 'src/orders.ts',
			},
		]);
		expect(snapshot).not.toHaveProperty('functions');
		expect(snapshot).not.toHaveProperty('callSites');
	});

	test('later transforms of the same file keep a single source entry', () => {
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

		expect(snapshotInstrumentationManifest()?.sources).toHaveLength(1);
	});

	test('returns a prebuilt build-time manifest when no runtime deltas exist', () => {
		recordPrebuiltInstrumentationManifest({
			schema_version: 4,
			sources: [{ packageRelativePath: 'src/app.ts' }],
		});

		expect(snapshotInstrumentationManifest()?.sources[0]?.packageRelativePath).toBe('src/app.ts');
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
