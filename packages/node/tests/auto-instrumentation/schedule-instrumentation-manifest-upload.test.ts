import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { resolve } from 'node:path';
import { functionMetricsTraceDeclaration } from '@rasputin-ai/core';
import { encodeFunctionPlan } from '@rasputin-ai/recorder';
import {
	isInstrumentationManifestDirty,
	recordInstrumentationManifestDelta,
	resetInstrumentationManifestRegistry,
} from '../../src/auto-instrumentation/instrumentation-manifest-registry';
import { scheduleInstrumentationManifestUpload } from '../../src/auto-instrumentation/schedule-instrumentation-manifest-upload';

const recordFailFile = () => {
	const filePath = resolve('packages/node/src/fail.ts');
	const plan = encodeFunctionPlan({ filePath, name: 'fail', line: 1, column: 7 });
	recordInstrumentationManifestDelta(filePath, {
		functions: [
			{
				plan,
				functionId: plan[0],
				metricsDeclaration: functionMetricsTraceDeclaration({ runtimeId: plan[0] }),
				filePath,
				name: 'fail',
				startLine: 1,
				startColumn: 7,
				endLine: 1,
				endColumn: 40,
				params: [],
				paramNames: new Set(),
				instrumented: true,
			},
		],
		callSites: [],
		destructures: [],
	});
};

afterEach(() => {
	resetInstrumentationManifestRegistry();
});

const verifiedPayload = {
	ok: true,
	verification: {
		status: 'verified' as const,
		verified: 1,
		unresolved: [] as [],
		packages: [{ packageName: '@rasputin-ai/node', repositoryRoot: 'node' }],
	},
};

const preflightThen = (
	upload: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
) => {
	return async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).endsWith('/preflight')) {
			return Response.json({
				status: 'success',
				payload: { outcome: 'upload', uploadToken: 'tok' },
			});
		}
		return upload(input, init);
	};
};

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
			logSuccess: true,
			fetch: preflightThen(async (_input, init) => {
				received.push(init?.body ? JSON.parse(String(init.body)) : null);
				return Response.json({
					status: 'success',
					payload: verifiedPayload,
				});
			}),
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
				schema_version: 3,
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
			fetch: preflightThen(() =>
				Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: { status: 'verified', verified: 1, unresolved: [] },
					},
				}),
			),
		});
		await handle.wait();
		handle.disconnect();
		expect(info).not.toHaveBeenCalled();
		info.mockRestore();
	});

	test('debounces rapid registry changes into one upload', async () => {
		let calls = 0;
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: preflightThen(async () => {
				calls += 1;
				return Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: { status: 'verified', verified: 1, unresolved: [] },
					},
				});
			}),
		});
		recordFailFile();
		recordFailFile();
		recordFailFile();
		expect(calls).toBe(0);
		await Bun.sleep(600);
		handle.disconnect();
		expect(calls).toBe(1);
	});

	test('serializes concurrent flushSoon calls onto one in-flight upload', async () => {
		recordFailFile();
		let inflight = 0;
		let peak = 0;
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: preflightThen(async () => {
				inflight += 1;
				peak = Math.max(peak, inflight);
				await Bun.sleep(40);
				inflight -= 1;
				return Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: { status: 'verified', verified: 1, unresolved: [] },
					},
				});
			}),
		});
		for (let index = 0; index < 10; index++) handle.flushSoon();
		await handle.wait();
		handle.disconnect();
		expect(peak).toBe(1);
	});

	test('aborting disconnect settles wait even when fetch ignores the signal', async () => {
		recordFailFile();
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: () => new Promise(() => {}),
		});
		const waited = handle.wait();
		handle.disconnect();
		await Promise.race([waited.then(() => 'done'), Bun.sleep(200).then(() => 'timeout')]);
		expect(
			await Promise.race([waited.then(() => 'done'), Bun.sleep(50).then(() => 'timeout')]),
		).toBe('done');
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
			fetch: preflightThen(() =>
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
			),
		});
		await handle.wait();
		handle.disconnect();
		expect(String(warn.mock.calls[0]?.[0])).toContain('Could not uniquely locate package @sc/api.');
		expect(String(warn.mock.calls[0]?.[0])).toContain('Runtime recording is unaffected.');
		warn.mockRestore();
	});

	test('does not upload until start when deferStart is set', async () => {
		recordFailFile();
		let calls = 0;
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			deferStart: true,
			fetch: preflightThen(async () => {
				calls += 1;
				return Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: { status: 'verified', verified: 1, unresolved: [] },
					},
				});
			}),
		});
		await Bun.sleep(600);
		expect(calls).toBe(0);
		handle.start();
		await Bun.sleep(600);
		handle.disconnect();
		expect(calls).toBe(1);
	});

	test('retries a failed upload without another flushSoon', async () => {
		recordFailFile();
		let calls = 0;
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'a'.repeat(40),
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: preflightThen(async () => {
				calls += 1;
				if (calls === 1) return new Response('fail', { status: 500 });
				return Response.json({
					status: 'success',
					payload: {
						ok: true,
						verification: { status: 'verified', verified: 1, unresolved: [] },
					},
				});
			}),
		});
		await handle.wait();
		expect(calls).toBe(1);
		await Bun.sleep(3_200);
		handle.disconnect();
		expect(calls).toBe(2);
	}, 10_000);

	test('retries a failed upload on the next flushSoon', async () => {
		recordFailFile();
		let calls = 0;
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'a'.repeat(40),
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: preflightThen(async () => {
				calls += 1;
				return new Response('fail', { status: 500 });
			}),
		});
		await handle.wait();
		const afterFailure = calls;
		handle.flushSoon();
		await handle.wait();
		handle.disconnect();
		expect(afterFailure).toBe(1);
		expect(calls).toBeGreaterThan(afterFailure);
	});

	test('a stored preflight still marks the generation uploaded', async () => {
		recordFailFile();
		let uploads = 0;
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: async (input) => {
				if (String(input).endsWith('/preflight')) {
					return Response.json({
						status: 'success',
						payload: { outcome: 'stored', verification: verifiedPayload.verification },
					});
				}
				uploads += 1;
				return new Response('nope', { status: 500 });
			},
		});
		await handle.wait();
		expect(await handle.verify()).toMatchObject({ status: 'verified', verified: 1 });
		handle.disconnect();
		expect(uploads).toBe(0);
		expect(isInstrumentationManifestDirty()).toBe(false);
	});

	test('does not mark the generation uploaded while another upload is in progress', async () => {
		recordFailFile();
		const handle = scheduleInstrumentationManifestUpload({
			projectApiKey: 'test-key',
			release: 'abcdef0',
			apiUrl: 'http://localhost:3000',
			enabled: true,
			logSuccess: false,
			fetch: async () =>
				Response.json({
					status: 'success',
					payload: { outcome: 'in_progress', retryAfterMs: 50 },
				}),
		});
		await handle.wait(200);
		expect(isInstrumentationManifestDirty()).toBe(true);
		handle.disconnect();
	});
});
