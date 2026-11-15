import { describe, expect, spyOn, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { fingerprintInstrumentationManifestUpload } from '../../src/derivation/fingerprint-instrumentation-manifest-upload';
import { functionMetricsTraceDeclaration } from '../../src/function-metrics/function-metrics-trace-declaration';
import {
	INSTRUMENTATION_MANIFEST_UPLOAD_RESERVATION_MS,
	PREFLIGHT_MAX_WAIT_MS,
	uploadInstrumentationManifest,
} from '../../src/instrumentation-manifest/upload-instrumentation-manifest';

const URL = 'http://localhost:3000/instrumentationManifest';
const PREFLIGHT = `${URL}/preflight`;

const emptyManifest = {
	schema_version: 3 as const,
	functions: [],
	callSites: [],
};

const verification = { status: 'verified' as const, verified: 0, unresolved: [] };
const unavailable = { status: 'unavailable' as const, verified: 0, unresolved: [] };

const success = (payload: unknown) =>
	Response.json({
		status: 'success',
		payload,
	});

const decodeBody = (init?: RequestInit) => {
	const encoding = new Headers(init?.headers).get('content-encoding');
	const raw = init?.body;
	const bytes = raw instanceof Uint8Array ? raw : Buffer.from(String(raw ?? ''));
	return JSON.parse(
		encoding === 'gzip' ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8'),
	);
};

describe('uploadInstrumentationManifest', () => {
	test('preflights then POSTs the manifest with the reservation token', async () => {
		const calls: { url: string; body: unknown }[] = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const body = decodeBody(init);
			calls.push({ url, body });
			if (url === PREFLIGHT) {
				return success({ outcome: 'upload', uploadToken: 'tok-1' });
			}
			return success({ ok: true, verification });
		};

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'test-key',
				release: 'abc1234',
				manifest: emptyManifest,
				fetch,
			}),
		).toEqual({ ok: true, verification });
		expect(calls).toEqual([
			{
				url: PREFLIGHT,
				body: {
					release: 'abc1234',
					fingerprint: fingerprintInstrumentationManifestUpload(emptyManifest),
				},
			},
			{
				url: URL,
				body: {
					release: 'abc1234',
					manifest: emptyManifest,
					fingerprint: fingerprintInstrumentationManifestUpload(emptyManifest),
					uploadToken: 'tok-1',
				},
			},
		]);
	});

	test('skips the full upload when the fingerprint is already stored', async () => {
		const calls: string[] = [];
		const fetch = async (input: string | URL | Request) => {
			calls.push(String(input));
			return success({ outcome: 'stored', verification: unavailable });
		};

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'test-key',
				release: 'abc1234',
				manifest: emptyManifest,
				fetch,
			}),
		).toEqual({ ok: true, verification: unavailable });
		expect(calls).toEqual([PREFLIGHT]);
	});

	test('waits for an in-progress reservation then skips once stored', async () => {
		let preflights = 0;
		const fetch = async (input: string | URL | Request) => {
			if (String(input) !== PREFLIGHT) throw new Error('unexpected upload');
			preflights += 1;
			if (preflights === 1) {
				return success({ outcome: 'in_progress', retryAfterMs: 1 });
			}
			return success({ outcome: 'stored', verification: unavailable });
		};

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'test-key',
				release: 'abc1234',
				manifest: emptyManifest,
				fetch,
			}),
		).toEqual({ ok: true, verification: unavailable });
		expect(preflights).toBe(2);
	});

	test('does not POST when preflight is missing', async () => {
		const calls: string[] = [];
		const fetch = async (input: string | URL | Request) => {
			calls.push(String(input));
			return new Response('nope', { status: 404 });
		};

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'test-key',
				release: 'abc1234',
				manifest: emptyManifest,
				fetch,
			}),
		).toEqual({ ok: false });
		expect(calls).toEqual([PREFLIGHT]);
	});

	test('does not fall back to a full upload after a transient preflight failure', async () => {
		const calls: string[] = [];
		const fetch = async (input: string | URL | Request) => {
			calls.push(String(input));
			return new Response('nope', { status: 500 });
		};

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'k',
				release: 'abc1234',
				manifest: emptyManifest,
				fetch,
			}),
		).toEqual({ ok: false });
		expect(calls).toEqual([PREFLIGHT]);
	});

	test('returns failed on blank release, network error, or cancelled wait', async () => {
		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'k',
				release: '   ',
				manifest: emptyManifest,
			}),
		).toEqual({ ok: false });

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'k',
				release: 'abc1234',
				manifest: emptyManifest,
				fetch: async () => {
					throw new Error('offline');
				},
			}),
		).toEqual({ ok: false });

		const controller = new AbortController();
		const pending = uploadInstrumentationManifest({
			url: URL,
			projectApiKey: 'k',
			release: 'abc1234',
			manifest: emptyManifest,
			signal: controller.signal,
			fetch: async () => success({ outcome: 'in_progress', retryAfterMs: 5_000 }),
		});
		controller.abort();
		expect(await pending).toEqual({ ok: false });
	});

	test('gzips manifests above the JSON threshold', async () => {
		const calls: Array<{ url: string; encoding: string | null; body: unknown }> = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({
				url,
				encoding: new Headers(init?.headers).get('content-encoding'),
				body: decodeBody(init),
			});
			if (url === PREFLIGHT) return success({ outcome: 'upload', uploadToken: 'tok-1' });
			return success({ verification });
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
		).toEqual({ ok: true, verification });
		expect(calls[0]?.url).toBe(PREFLIGHT);
		expect(calls[0]?.encoding).toBeNull();
		expect(calls[1]).toEqual({
			url: URL,
			encoding: 'gzip',
			body: {
				release: 'abc1234',
				manifest,
				fingerprint: fingerprintInstrumentationManifestUpload(manifest),
				uploadToken: 'tok-1',
			},
		});
	});

	test('bounds HTTP requests with a deadline signal', async () => {
		let seen: AbortSignal | undefined;
		const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
			seen = init?.signal ?? undefined;
			return success({ outcome: 'stored', verification: unavailable });
		};

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'test-key',
				release: 'abc1234',
				manifest: emptyManifest,
				fetch,
			}),
		).toEqual({ ok: true, verification: unavailable });
		expect(seen).toBeInstanceOf(AbortSignal);
		expect(seen?.aborted).toBe(false);
	});

	test('aborts a hung preflight when the deadline signal fires', async () => {
		const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
			const signal = init?.signal;
			if (!signal) throw new Error('missing signal');
			if (signal.aborted) {
				const error = new Error('The operation was aborted');
				error.name = 'AbortError';
				throw error;
			}
			return new Promise<Response>((_resolve, reject) => {
				signal.addEventListener(
					'abort',
					() => {
						const error = new Error('The operation was aborted');
						error.name = 'AbortError';
						reject(error);
					},
					{ once: true },
				);
			});
		};

		const controller = new AbortController();
		const pending = uploadInstrumentationManifest({
			url: URL,
			projectApiKey: 'test-key',
			release: 'abc1234',
			manifest: emptyManifest,
			fetch,
			signal: controller.signal,
		});
		controller.abort();
		expect(await pending).toEqual({ ok: false });
	});

	test('wait budget outlives the server reservation so a waiter can take over', () => {
		expect(PREFLIGHT_MAX_WAIT_MS).toBeGreaterThan(INSTRUMENTATION_MANIFEST_UPLOAD_RESERVATION_MS);
	});

	test('a waiting caller takes over after the reservation expires', async () => {
		let now = 0;
		const nowSpy = spyOn(Date, 'now').mockImplementation(() => now);

		try {
			const fetch = async (input: string | URL | Request) => {
				if (String(input) === PREFLIGHT) {
					if (now < INSTRUMENTATION_MANIFEST_UPLOAD_RESERVATION_MS) {
						now += 10_000;
						return success({ outcome: 'in_progress', retryAfterMs: 1 });
					}
					return success({ outcome: 'upload', uploadToken: 'tok-takeover' });
				}
				return success({ ok: true, verification });
			};

			expect(
				await uploadInstrumentationManifest({
					url: URL,
					projectApiKey: 'test-key',
					release: 'abc1234',
					manifest: emptyManifest,
					fetch,
				}),
			).toEqual({ ok: true, verification });
			expect(now).toBeGreaterThanOrEqual(INSTRUMENTATION_MANIFEST_UPLOAD_RESERVATION_MS);
		} finally {
			nowSpy.mockRestore();
		}
	});

	test('retries preflight after a stale reservation conflict', async () => {
		let preflights = 0;
		let uploads = 0;
		const fetch = async (input: string | URL | Request) => {
			if (String(input) === PREFLIGHT) {
				preflights += 1;
				if (preflights === 1) return success({ outcome: 'upload', uploadToken: 'stale' });
				return success({ outcome: 'stored', verification: unavailable });
			}
			uploads += 1;
			return new Response('nope', { status: 409 });
		};

		expect(
			await uploadInstrumentationManifest({
				url: URL,
				projectApiKey: 'test-key',
				release: 'abc1234',
				manifest: emptyManifest,
				fetch,
			}),
		).toEqual({ ok: true, verification: unavailable });
		expect(preflights).toBe(2);
		expect(uploads).toBe(1);
	});
});
