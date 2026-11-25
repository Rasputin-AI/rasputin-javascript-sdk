import { afterEach, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import type { ExecutionRecorderOptions } from '@rasputin-ai/node';
import { Elysia } from 'elysia';
import { RasputinInit } from '../src/rasputin-init';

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

const executionKeysOf = (received: Captured[]) => {
	const keys: string[] = [];
	for (const item of received) {
		if (!item.url.includes('/ingest/executionMetrics')) continue;
		const body = item.body;
		if (!body || typeof body !== 'object' || !('execution_types' in body)) continue;
		const types = body.execution_types;
		if (!Array.isArray(types)) continue;
		for (const entry of types) {
			if (!entry || typeof entry !== 'object' || !('execution_key' in entry)) continue;
			if (typeof entry.execution_key === 'string') keys.push(entry.execution_key);
		}
	}
	return keys;
};

describe('Elysia execution recording sync', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];

	afterEach(async () => {
		while (inits.length) {
			await inits.pop()?.client.close();
		}
	});

	const init = (fetch: TestFetch, executionRecorder: ExecutionRecorderOptions = {}) => {
		const created = RasputinInit(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
				executionRecorder,
			},
			{
				fetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push(created);
		return created;
	};

	test('successful HTTP still syncs instance presence and exports execution metrics', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const touch = client.execution.trace('src/http.ts:touch', () => 'ok');
		const app = new Elysia()
			.use(plugin)
			.onRequest(() => {
				touch();
			})
			.get('/orders/:id', () => ({ ok: true }));
		expect((await app.handle(new Request('http://localhost/orders/1'))).status).toBe(200);
		await client.flush(5_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				sdk_name: '@rasputin-ai/elysia',
				release: 'abcdef0',
				reported_mode: 'adaptive',
			},
		});
		expect(sync?.body).not.toHaveProperty('types');
		expect(executionKeysOf(received)).toContain('http:GET:/orders/:id');
		expect(received.some((item) => item.url.endsWith('/ingest'))).toBe(false);
	});

	test('alwaysCaptureValues true reports full mode on sync', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch, {
			alwaysCaptureValues: true,
			dynamicFullCaptureDurationMs: 60_000,
		});
		const app = new Elysia().use(plugin).get('/orders/:id', () => ({ ok: true }));
		expect((await app.handle(new Request('http://localhost/orders/1'))).status).toBe(200);
		await client.flush(5_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				reported_mode: 'full',
				reported_settings: { fullCaptureDurationMs: 60_000 },
			},
		});
	});

	test('sessions: false does not POST /sync and still exports execution metrics', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch, { sessions: false });
		const app = new Elysia().use(plugin).get('/orders/:id', () => ({ ok: true }));
		expect((await app.handle(new Request('http://localhost/orders/1'))).status).toBe(200);
		await client.flush(5_000);
		expect(received.some((item) => item.url.endsWith('/sync'))).toBe(false);
		expect(executionKeysOf(received)).toContain('http:GET:/orders/:id');
		expect(received.some((item) => item.url.endsWith('/ingest'))).toBe(false);
	});
});
