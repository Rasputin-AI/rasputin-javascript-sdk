import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { resolve } from 'node:path';
import { encodeAutomaticFunctionSource } from '../../execution-recorder/automatic-runtime';
import {
	recordInstrumentationManifestDelta,
	resetInstrumentationManifestRegistry,
} from '../instrumentation-manifest-registry';
import { scheduleInstrumentationManifestUpload } from '../schedule-instrumentation-manifest-upload';

const recordFailFile = () => {
	const filePath = resolve('node/src/fail.ts');
	recordInstrumentationManifestDelta(filePath, {
		functions: [
			{
				sourceToken: encodeAutomaticFunctionSource({
					filePath,
					name: 'fail',
					line: 1,
					column: 7,
				}),
				filePath,
				name: 'fail',
				startLine: 1,
				startColumn: 7,
				endLine: 1,
				endColumn: 40,
				params: [],
				paramNames: new Set(),
			},
		],
		callSites: [],
		destructures: [],
	});
};

afterEach(() => {
	resetInstrumentationManifestRegistry();
});

describe('scheduleInstrumentationManifestUpload', () => {
	test('uploads a dirty snapshot and logs a success report', async () => {
		recordFailFile();
		const info = spyOn(console, 'info').mockImplementation(() => {});
		const received: unknown[] = [];
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			fetch: async (_input, init) => {
				received.push(init?.body ? JSON.parse(String(init.body)) : null);
				return Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: {
							status: 'verified',
							verified: 1,
							unresolved: [],
							packages: [{ packageName: '@rasputin-ai/node', repositoryRoot: 'node' }],
						},
					},
				});
			},
		});

		await handle.wait();
		expect(await handle.verify()).toMatchObject({
			status: 'verified',
			verified: 1,
			unresolved: [],
		});
		handle.disconnect();

		expect(received).toHaveLength(1);
		expect(info.mock.calls[0]?.[0]).toContain('✓ @rasputin-ai/node → node');
		info.mockRestore();
		expect(received[0]).toMatchObject({
			release: 'abcdef0',
			manifest: {
				schema_version: 2,
				functions: [
					{
						functionId: expect.stringMatching(/^rf_/),
						name: 'fail',
						source: {
							packageName: '@rasputin-ai/node',
							packageRelativePath: 'src/fail.ts',
						},
					},
				],
			},
		});
	});

	test('does not print success reports when logSuccess is false', async () => {
		recordFailFile();
		const info = spyOn(console, 'info').mockImplementation(() => {});
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: async () =>
				Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: { status: 'verified', verified: 1, unresolved: [] },
					},
				}),
		});
		await handle.wait();
		handle.disconnect();
		expect(info).not.toHaveBeenCalled();
		info.mockRestore();
	});

	test('always warns when package roots are ambiguous', async () => {
		recordFailFile();
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: async () =>
				Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: {
							status: 'ambiguous',
							verified: 0,
							unresolved: [
								{
									packageName: '@sc/api',
									packageRelativePath: 'src/plugins/core.plugin.ts',
									reason: 'ambiguous',
									candidates: [
										'apps/api/src/plugins/core.plugin.ts',
										'examples/api/src/plugins/core.plugin.ts',
									],
								},
							],
						},
					},
				}),
		});
		await handle.wait();
		handle.disconnect();
		expect(String(warn.mock.calls[0]?.[0])).toContain('Could not uniquely locate package @sc/api.');
		expect(String(warn.mock.calls[0]?.[0])).toContain('Runtime recording is unaffected.');
		warn.mockRestore();
	});
});
