import { afterEach, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import type { LocalArtifacts } from '../src/vite/artifacts.ts';
import { uploadBrowserArtifacts } from '../src/vite/upload-browser-artifacts.ts';

const RELEASE = 'a39498e31207580763ebac2c752a82fdb30b133b';

const artifacts: LocalArtifacts = {
	schema_version: 1 as const,
	buildId: 'b_test_compile',
	functions: [],
	identities: [],
	callSites: [],
	destructures: [],
	expressionSites: [],
	classification: { full: 0, structure: 0, skip: 0, reactiveSparse: 0, expressionSites: 0 },
	debugImages: [],
	verificationFailed: [],
};

describe('uploadBrowserArtifacts', () => {
	const previousKey = process.env.RASPUTIN_PROJECT_API_KEY;

	afterEach(() => {
		if (previousKey === undefined) delete process.env.RASPUTIN_PROJECT_API_KEY;
		else process.env.RASPUTIN_PROJECT_API_KEY = previousKey;
	});

	test('skips blank keys, DSN public keys, and full DSN values', async () => {
		process.env.RASPUTIN_PROJECT_API_KEY = '';
		expect(await uploadBrowserArtifacts({ artifacts, release: RELEASE })).toBe('skipped');
		expect(
			await uploadBrowserArtifacts({
				artifacts,
				release: RELEASE,
				projectApiKey: 'rdn_public',
			}),
		).toBe('skipped');
		expect(
			await uploadBrowserArtifacts({
				artifacts,
				release: RELEASE,
				projectApiKey: 'https://rdn_public@api.rasputinai.dev/proj_1',
			}),
		).toBe('skipped');
	});

	test('POSTs artifacts with a secret project API key', async () => {
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({
				url: String(input),
				authorization: new Headers(init?.headers).get('authorization'),
			});
			return Response.json({ ok: true }, { status: 201 });
		}) as typeof fetch;
		try {
			expect(
				await uploadBrowserArtifacts({
					artifacts,
					release: RELEASE,
					projectApiKey: 'rp_secret',
					apiUrl: 'https://api.rasputinai.dev',
				}),
			).toBe('uploaded');
			expect(calls).toEqual([
				{
					url: 'https://api.rasputinai.dev/browserArtifacts',
					authorization: 'Bearer rp_secret',
				},
			]);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});

	test('sends replace so a later snapshot of the same compile can update', async () => {
		const bodies: unknown[] = [];
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? '{}')));
			return Response.json({ ok: true }, { status: 200 });
		}) as typeof fetch;
		try {
			expect(
				await uploadBrowserArtifacts({
					artifacts,
					release: RELEASE,
					projectApiKey: 'rp_secret',
					apiUrl: 'https://api.rasputinai.dev',
					replace: true,
				}),
			).toBe('uploaded');
			expect(bodies).toEqual([
				expect.objectContaining({
					buildId: 'b_test_compile',
					release: RELEASE,
					replace: true,
				}),
			]);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});

	test('gzips artifacts above the JSON threshold', async () => {
		const calls: Array<{ encoding: string | null; body: unknown }> = [];
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const encoding = new Headers(init?.headers).get('content-encoding');
			const raw = init?.body;
			const bytes = raw instanceof Uint8Array ? raw : Buffer.from(String(raw ?? ''));
			calls.push({
				encoding,
				body: JSON.parse(
					encoding === 'gzip' ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8'),
				),
			});
			return Response.json({ ok: true }, { status: 201 });
		}) as typeof fetch;
		try {
			const large: LocalArtifacts = {
				...artifacts,
				functions: [
					{
						functionId: 'rf_pad',
						name: 'pad',
						packageName: null,
						packageRelativePath: `src/${'x'.repeat(40_000)}.ts`,
						line: 1,
						column: 1,
						endLine: 1,
						endColumn: 2,
						params: [],
						filePath: '/tmp/pad.ts',
						captureClass: 'full',
						captureReason: 'entry',
					},
				],
			};
			expect(
				await uploadBrowserArtifacts({
					artifacts: large,
					release: RELEASE,
					projectApiKey: 'rp_secret',
					apiUrl: 'https://api.rasputinai.dev',
				}),
			).toBe('uploaded');
			expect(calls).toEqual([
				{
					encoding: 'gzip',
					body: expect.objectContaining({ buildId: 'b_test_compile', release: RELEASE }),
				},
			]);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});

	test('same buildId with different content is a conflict', async () => {
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			Response.json({ message: 'conflict' }, { status: 409 })) as unknown as typeof fetch;
		try {
			expect(
				await uploadBrowserArtifacts({
					artifacts,
					release: RELEASE,
					projectApiKey: 'rp_secret',
					apiUrl: 'https://api.rasputinai.dev',
				}),
			).toBe('conflict');
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});
