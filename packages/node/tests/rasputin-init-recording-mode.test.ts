import { afterEach, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import type { ExecutionRecorderOptions } from '../src/execution-recorder';
import { RasputinInit, type RasputinNodeClient } from '../src/rasputin-init';

const LOCAL_API = 'http://localhost:3000';

type TestFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Captured = { url: string; body: unknown };

const parseBody = (raw: RequestInit['body']) => {
	if (raw === undefined || raw === null) return null;
	if (typeof raw === 'string') return JSON.parse(raw);
	if (raw instanceof Uint8Array) {
		const encoded = Buffer.from(raw);
		const json =
			encoded[0] === 0x1f && encoded[1] === 0x8b
				? gunzipSync(encoded).toString('utf8')
				: encoded.toString('utf8');
		return JSON.parse(json);
	}
	return { binary: true };
};

const recordingFetch = (): { fetch: TestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const fetchImpl: TestFetch = async (input, init) => {
		received.push({ url: String(input), body: parseBody(init?.body) });
		if (String(input).endsWith('/sync')) {
			return Response.json({
				server_time: new Date().toISOString(),
				activations: [],
				sessions: [],
			});
		}
		return Response.json({ ok: true });
	};
	return { fetch: fetchImpl, received };
};

const baseOptions = {
	dsn: 'http://rdn_test@localhost/proj_test',
	projectApiKey: 'rp_test',
	environment: 'local' as const,
	release: 'abcdef0',
	apiUrl: LOCAL_API,
	moduleUrl: import.meta.url,
	logSuccess: false,
	installGlobalHandlers: false,
	installTransportSignalHandlers: false,
};

describe('RasputinInit recording mode', () => {
	const clients: RasputinNodeClient[] = [];

	afterEach(async () => {
		while (clients.length) {
			await clients.pop()?.close();
		}
	});

	const init = (fetch: TestFetch, executionRecorder?: ExecutionRecorderOptions) => {
		const client = RasputinInit({ ...baseOptions, executionRecorder }, { fetch });
		clients.push(client);
		return client;
	};

	test('omitted recorder options report adaptive mode', async () => {
		const { fetch, received } = recordingFetch();
		const client = init(fetch);
		await client.flush(5_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: { sdk_name: '@rasputin-ai/node', reported_mode: 'adaptive' },
		});
	});

	test('alwaysCaptureValues false reports adaptive duration on the existing wire field', async () => {
		const { fetch, received } = recordingFetch();
		const client = init(fetch, {
			alwaysCaptureValues: false,
			dynamicFullCaptureDurationMs: 60_000,
		});
		await client.flush(5_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				reported_mode: 'adaptive',
				reported_settings: { fullCaptureDurationMs: 60_000 },
			},
		});
	});

	test('alwaysCaptureValues true reports full mode', async () => {
		const { fetch, received } = recordingFetch();
		const client = init(fetch, {
			alwaysCaptureValues: true,
			dynamicFullCaptureDurationMs: 60_000,
		});
		await client.flush(5_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				reported_mode: 'full',
				reported_settings: { fullCaptureDurationMs: 60_000 },
			},
		});
	});

	test('enabled false leaves metrics running without recording sync', async () => {
		const { fetch, received } = recordingFetch();
		const client = init(fetch, { enabled: false });
		const boom = client.execution.trace('src/jobs.ts:boom', () => {
			throw new Error('off');
		});
		const scope = client.execution.createScope({ kind: 'job', name: 'sync' });
		expect(() =>
			scope.run(() => {
				boom();
			}),
		).toThrow('off');
		scope.finish();
		await client.flush(5_000);
		expect(client.getStats().recorder.functionCallsObserved).toBe(0);
		expect(received.some((item) => item.url.endsWith('/sync'))).toBe(false);
	});
});
