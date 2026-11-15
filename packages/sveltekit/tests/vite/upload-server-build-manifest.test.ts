import { afterEach, describe, expect, test } from 'bun:test';
import { INSTRUMENTATION_MANIFEST_SCHEMA_VERSION } from '@rasputin-ai/core';
import { uploadServerBuildManifest } from '../../src/vite/upload-build-artifacts';

const API_URL = 'http://rasputin.test';
const previousFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = previousFetch;
});

describe('uploadServerBuildManifest', () => {
	test('treats a stored preflight as a successful build upload', async () => {
		const urls: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			urls.push(String(input));
			return Response.json({
				status: 'success',
				payload: {
					outcome: 'stored',
					verification: { status: 'unavailable', verified: 0, unresolved: [] },
				},
			});
		}) as typeof fetch;

		expect(
			await uploadServerBuildManifest({
				manifest: {
					schema_version: INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
					functions: [],
					callSites: [],
				},
				release: 'abcdef0',
				projectApiKey: 'rp_sk_build_key',
				apiUrl: API_URL,
			}),
		).toBe('uploaded');
		expect(urls).toEqual([`${API_URL}/instrumentationManifest/preflight`]);
	});
});
