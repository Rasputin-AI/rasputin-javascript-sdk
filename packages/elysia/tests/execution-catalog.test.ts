import { afterEach, describe, expect, test } from 'bun:test';
import type { ExecutionRecorderOptions } from '@rasputin-ai/node';
import { Elysia } from 'elysia';
import { RasputinInit } from '../src/rasputin-init';

const LOCAL_API = 'http://localhost:3000';

type TestFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Captured = { url: string; body: unknown };

const recordingFetch = (): { fetch: TestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const fetchImpl: TestFetch = async (input, init) => {
		const raw = init?.body;
		const body = typeof raw === 'string' ? JSON.parse(raw) : raw ? { binary: true } : null;
		received.push({ url: String(input), body });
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

describe('Elysia execution catalog', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];

	afterEach(async () => {
		while (inits.length) {
			await inits.pop()?.client.close();
		}
	});

	const init = (
		fetch: TestFetch,
		executionRecorder: ExecutionRecorderOptions = { mode: 'full' },
	) => {
		const created = RasputinInit(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'test',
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

	test('successful HTTP and onRequest middleware report the late route', async () => {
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
		const types = (sync?.body as { types?: Array<{ execution_key?: string }> } | null)?.types ?? [];
		expect(types.some((entry) => entry.execution_key === 'http:GET:/orders/:id')).toBe(true);
		expect(received.some((item) => item.url.endsWith('/ingest'))).toBe(false);
	});

	test('sessions: false does not POST catalog sync', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch, { mode: 'full', sessions: false });
		const app = new Elysia().use(plugin).get('/orders/:id', () => ({ ok: true }));
		expect((await app.handle(new Request('http://localhost/orders/1'))).status).toBe(200);
		await client.flush(5_000);
		expect(received.some((item) => item.url.endsWith('/sync'))).toBe(false);
		expect(received.some((item) => item.url.endsWith('/ingest'))).toBe(false);
	});
});
