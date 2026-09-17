import { describe, expect, test } from 'bun:test';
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
			destructures: [],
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
					destructures: [],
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
					destructures: [],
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
					destructures: [],
				},
				fetch: async () => new Response('nope', { status: 401 }),
			}),
		).toEqual({ ok: false });
	});
});
