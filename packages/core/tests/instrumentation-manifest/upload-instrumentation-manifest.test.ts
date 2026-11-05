import { describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { functionMetricsTraceDeclaration } from '../../src/function-metrics/function-metrics-trace-declaration';
import { uploadInstrumentationManifest } from '../../src/instrumentation-manifest/upload-instrumentation-manifest';

const URL = 'http://localhost:3000/instrumentationManifest';

describe('uploadInstrumentationManifest', () => {
	test('POSTs { release, manifest } with bearer auth', async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return Response.json({
				status: 'success',
				payload: {
					ok: true,
					verification: { status: 'verified', verified: 0, unresolved: [] },
				},
			});
		};

		const manifest = {
			schema_version: 3 as const,
			functions: [],
			callSites: [],
		};

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'test-key',
				release: 'abc1234',
				manifest,
				fetch,
			}),
		).toEqual({
			ok: true,
			verification: { status: 'verified', verified: 0, unresolved: [] },
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(URL);
		expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer test-key');
		expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
			release: 'abc1234',
			manifest,
		});
	});

	test('returns failed on blank release, network error, or non-OK without throwing', async () => {
		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'k',
				release: '   ',
				manifest: {
					schema_version: 3,
					functions: [],
					callSites: [],
				},
			}),
		).toEqual({ ok: false });

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'k',
				release: 'abc1234',
				manifest: {
					schema_version: 3,
					functions: [],
					callSites: [],
				},
				fetch: async () => {
					throw new Error('offline');
				},
			}),
		).toEqual({ ok: false });

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'k',
				release: 'abc1234',
				manifest: {
					schema_version: 3,
					functions: [],
					callSites: [],
				},
				fetch: async () => new Response('nope', { status: 401 }),
			}),
		).toEqual({ ok: false });
	});

	test('gzips manifests above the JSON threshold', async () => {
		const calls: Array<{ encoding: string | null; body: unknown }> = [];
		const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
			const encoding = new Headers(init?.headers).get('content-encoding');
			const raw = init?.body;
			const bytes = raw instanceof Uint8Array ? raw : Buffer.from(String(raw ?? ''));
			calls.push({
				encoding,
				body: JSON.parse(
					encoding === 'gzip' ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8'),
				),
			});
			return Response.json({
				status: 'success',
				payload: { verification: { status: 'verified', verified: 0, unresolved: [] } },
			});
		};
		const manifest = {
			schema_version: 3 as const,
			functions: [
				{
					functionId: 'rf_pad',
					metricsDeclaration: functionMetricsTraceDeclaration({ runtimeId: 'rf_pad' }),
					source: { packageRelativePath: `src/${'x'.repeat(40_000)}.ts` },
					name: 'pad',
					startLine: 1,
					startColumn: 0,
					endLine: 1,
					endColumn: 0,
				},
			],
			callSites: [],
		};
		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'test-key',
				release: 'abc1234',
				manifest,
				fetch,
			}),
		).toEqual({
			ok: true,
			verification: { status: 'verified', verified: 0, unresolved: [] },
		});
		expect(calls).toEqual([{ encoding: 'gzip', body: { release: 'abc1234', manifest } }]);
	});
});
