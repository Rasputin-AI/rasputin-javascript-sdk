import { describe, expect, test } from 'bun:test';
import type { ExecutionScope, RasputinExecution } from '../src/index';
import * as nodeSdk from '../src/index';

type Assert<T extends true> = T;
type PublicExecutionKeys = keyof RasputinExecution;
type ExpectedExecutionKeys = 'createScope' | 'trace' | 'getStats';
type PublicScopeKeys = keyof ExecutionScope;
type ExpectedScopeKeys = 'run' | 'observeError' | 'finish' | 'captureInput';

type _ExecutionSurface = Assert<
	PublicExecutionKeys extends ExpectedExecutionKeys
		? ExpectedExecutionKeys extends PublicExecutionKeys
			? true
			: false
		: false
>;
type _ScopeSurface = Assert<
	PublicScopeKeys extends ExpectedScopeKeys
		? ExpectedScopeKeys extends PublicScopeKeys
			? true
			: false
		: false
>;

describe('public @rasputin-ai/node API', () => {
	test('the package root exports only RasputinInit', () => {
		expect(Object.keys(nodeSdk).sort()).toEqual(['RasputinInit']);
	});

	test('public execution objects only expose createScope, trace, and getStats', async () => {
		const client = nodeSdk.RasputinInit({
			dsn: 'http://rdn_test@localhost/proj_test',
			projectApiKey: 'rp_test',
			environment: 'local',
			release: 'abcdef0',
			apiUrl: 'http://127.0.0.1:1',
			logSuccess: false,
			installGlobalHandlers: false,
			installTransportSignalHandlers: false,
		});
		expect(Object.keys(client.execution).sort()).toEqual(['createScope', 'getStats', 'trace']);
		const scope = client.execution.createScope({ kind: 'custom' });
		expect(Object.keys(scope).sort()).toEqual(['captureInput', 'finish', 'observeError', 'run']);
		await client.close();
	});
});
