import { afterEach, describe, expect, test } from 'bun:test';
import { Elysia, t } from 'elysia';
import { RasputinInit } from '../src/rasputin-init';

const LOCAL_API = 'http://localhost:3000';

type TestFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Captured = { url: string; body: unknown };

const recordingFetch = (): { fetch: TestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const fetchImpl: TestFetch = async (input, init) => {
		received.push({
			url: String(input),
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
		});
		return Response.json({ ok: true });
	};
	return { fetch: fetchImpl, received };
};

const ingestRuntime = (received: Captured[]) => {
	const ingest = received.find((item) => item.url.endsWith('/ingest'));
	const event = (
		ingest?.body as {
			events?: Array<{
				request?: { method?: string; route?: string; status?: number };
				runtime_state?: {
					input?: unknown;
					execution?: { request?: { method?: string; route?: string; status?: number } };
				};
			}>;
		} | null
	)?.events?.[0];
	return event;
};

describe('Elysia execution input', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];

	afterEach(async () => {
		while (inits.length) {
			await inits.pop()?.client.close();
		}
	});

	const init = (fetch: TestFetch) => {
		const created = RasputinInit(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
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

	test('captures a parsed body on a handler error', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const app = new Elysia().use(plugin).post(
			'/checkout',
			() => {
				throw new Error('checkout failed');
			},
			{
				body: t.Object({
					sku: t.String(),
				}),
			},
		);

		const response = await app.handle(
			new Request('http://localhost/checkout', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ sku: 'sku_1' }),
			}),
		);
		await client.flush(5_000);

		expect(response.status).toBe(500);
		const event = ingestRuntime(received);
		expect(event?.runtime_state?.input).toEqual({ sku: 'sku_1' });
	});

	test('captures a parsed body that fails validation', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const app = new Elysia().use(plugin).post('/checkout', ({ body }) => body, {
			body: t.Object({
				sku: t.String(),
				qty: t.Number(),
			}),
		});

		const response = await app.handle(
			new Request('http://localhost/checkout', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ sku: 'sku_1', qty: 'two' }),
			}),
		);
		await client.flush(5_000);

		expect(response.status).toBe(422);
		const event = ingestRuntime(received);
		expect(event?.runtime_state?.input).toEqual({ sku: 'sku_1', qty: 'two' });
		expect(event?.request ?? event?.runtime_state?.execution?.request).toMatchObject({
			method: 'POST',
			route: '/checkout',
			status: 422,
		});
	});

	test('parse failures keep request metadata and skip input', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const app = new Elysia().use(plugin).post('/checkout', ({ body }) => body);

		const response = await app.handle(
			new Request('http://localhost/checkout', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{not-json',
			}),
		);
		await client.flush(5_000);

		expect(response.status).toBe(400);
		const event = ingestRuntime(received);
		expect(event?.request ?? event?.runtime_state?.execution?.request).toMatchObject({
			method: 'POST',
			route: '/checkout',
			status: 400,
		});
		expect(event?.runtime_state && 'input' in event.runtime_state).toBe(false);
	});

	test('capturing input leaves the handler body and raw request readable', async () => {
		const { fetch } = recordingFetch();
		const { plugin } = init(fetch);
		const app = new Elysia()
			.use(plugin)
			.post('/echo', ({ body }) => body)
			.all('/api/auth/*', async ({ request }) => request.json());

		const echoed = await app.handle(
			new Request('http://localhost/echo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ n: 1 }),
			}),
		);
		expect(echoed.status).toBe(200);
		expect(await echoed.json()).toEqual({ n: 1 });

		const raw = await app.handle(
			new Request('http://localhost/api/auth/sign-in/email', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ email: 'user@example.com', password: 'secret' }),
			}),
		);
		expect(raw.status).toBe(200);
		expect(await raw.json()).toEqual({ email: 'user@example.com', password: 'secret' });
	});
});
