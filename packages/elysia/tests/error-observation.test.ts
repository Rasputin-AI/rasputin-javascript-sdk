import { afterEach, describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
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

const ingestEvents = (received: Captured[]) => {
	const ingest = received.find((item) => item.url.endsWith('/ingest'));
	return (
		(
			ingest?.body as {
				events?: Array<{
					message?: string;
					request?: { route?: string };
					runtime_state?: {
						execution?: { name?: string; request?: { route?: string } };
						executionId?: string;
					};
				}>;
			} | null
		)?.events ?? []
	);
};

describe('Elysia observation capture', () => {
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

	test('concurrent requests keep independent runtime evidence', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const app = new Elysia().use(plugin).get('/boom/:id', ({ params }) => {
			throw new Error(`boom:${params.id}`);
		});
		const [left, right] = await Promise.all([
			app.handle(new Request('http://localhost/boom/left')),
			app.handle(new Request('http://localhost/boom/right')),
		]);
		expect(left.status).toBe(500);
		expect(right.status).toBe(500);
		await client.flush(5_000);
		const events = ingestEvents(received);
		const leftEvent = events.find((event) => event.message === 'boom:left');
		const rightEvent = events.find((event) => event.message === 'boom:right');
		expect(leftEvent?.runtime_state?.executionId).toBeTruthy();
		expect(rightEvent?.runtime_state?.executionId).toBeTruthy();
		expect(leftEvent?.runtime_state?.executionId).not.toBe(rightEvent?.runtime_state?.executionId);
	});

	test('reused Error objects stay request-local', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const shared = new Error('shared-elysia');
		const app = new Elysia().use(plugin).get('/shared/:id', () => {
			throw shared;
		});
		await app.handle(new Request('http://localhost/shared/a'));
		await app.handle(new Request('http://localhost/shared/b'));
		await client.flush(5_000);
		const events = ingestEvents(received).filter((event) => event.message === 'shared-elysia');
		expect(events).toHaveLength(2);
		expect(events[0]?.runtime_state?.executionId).not.toBe(events[1]?.runtime_state?.executionId);
	});

	test('reusing the same Request sequentially stays request-local', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		let n = 0;
		const app = new Elysia().use(plugin).get('/reuse', () => {
			n += 1;
			throw new Error(`reuse:${n}`);
		});
		const request = new Request('http://localhost/reuse');
		expect((await app.handle(request)).status).toBe(500);
		expect((await app.handle(request)).status).toBe(500);
		await client.flush(5_000);
		const first = ingestEvents(received).find((event) => event.message === 'reuse:1');
		const second = ingestEvents(received).find((event) => event.message === 'reuse:2');
		expect(first?.runtime_state?.executionId).toBeTruthy();
		expect(second?.runtime_state?.executionId).toBeTruthy();
		expect(first?.runtime_state?.executionId).not.toBe(second?.runtime_state?.executionId);
	});

	test('bare capture during an active request does not attach that request', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const app = new Elysia().use(plugin).get('/ok', ({ rasputin }) => {
			rasputin.captureException(new Error('manual-bare'));
			return 'ok';
		});
		expect((await app.handle(new Request('http://localhost/ok'))).status).toBe(200);
		await client.flush(5_000);
		const event = ingestEvents(received).find((item) => item.message === 'manual-bare');
		expect(event).toBeDefined();
		expect(event?.runtime_state).toBeUndefined();
	});
});
