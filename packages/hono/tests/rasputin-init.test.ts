import { afterEach, describe, expect, test } from 'bun:test';
import type { TransportFetch } from '@rasputin-ai/core';
import type { ExecutionRecorderOptions } from '@rasputin-ai/node';
import { Hono } from 'hono';
import { RasputinInit } from '../src/rasputin-init';

const LOCAL_API = 'http://localhost:3000';

type IngestFetch = TransportFetch;
type Captured = { url: string; body: unknown; authorization: string | null };

const recordingFetch = (): { ingestFetch: IngestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const ingestFetch: IngestFetch = async (input, init) => {
		received.push({
			url: String(input),
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
			authorization: new Headers(init?.headers).get('authorization'),
		});
		return Response.json({ ok: true });
	};
	return { ingestFetch, received };
};

const ingestEvent = (received: Captured[]) => {
	const ingest = received.find((item) => item.url.endsWith('/ingest'));
	return (
		ingest?.body as {
			events?: Array<{
				type?: string;
				message?: string;
				request?: { method?: string; route?: string; status?: number };
				runtime_state?: {
					execution?: { kind?: string; request?: Record<string, unknown> };
					events?: unknown[];
					functions?: Array<{ functionId: string; name: string }>;
				};
			}>;
		} | null
	)?.events?.[0];
};

describe('RasputinInit (Hono)', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];

	afterEach(async () => {
		while (inits.length) {
			await inits.pop()?.client.close();
		}
	});

	const init = (ingestFetch: IngestFetch, executionRecorder?: ExecutionRecorderOptions) => {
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
				fetch: ingestFetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push(created);
		return created;
	};

	test('broken route POSTs an event with method, route pattern, and status', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const app = new Hono();
		app.use(middleware);
		app.get('/orders/:id', () => {
			throw new TypeError('order exploded');
		});
		app.onError((error, c) => c.json({ message: 'handled-by-app', thrown: String(error) }, 500));

		const response = await app.request('/orders/42');
		await client.flush(5_000);

		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({ message: 'handled-by-app' });
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		expect(ingest).toBeDefined();
		expect(ingest?.authorization).toBe('Bearer rdn_test');
		expect(ingestEvent(received)).toMatchObject({
			type: 'TypeError',
			message: 'order exploded',
			request: {
				method: 'GET',
				route: '/orders/:id',
				status: 500,
			},
		});
	});

	test('automatically creates runtime state for an unwrapped handler error', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const app = new Hono();
		app.use(middleware);
		app.get('/plain-error', () => {
			throw new Error('plain handler failed');
		});

		await app.request('/plain-error');
		await client.flush(5_000);

		expect(ingestEvent(received)?.runtime_state).toMatchObject({
			execution: {
				kind: 'http',
				request: { method: 'GET', route: '/plain-error', status: 500 },
			},
			events: [],
		});
	});

	test('does not replace the app error response', async () => {
		const { ingestFetch } = recordingFetch();
		const { middleware } = init(ingestFetch, { enabled: true });
		const app = new Hono();
		app.use(middleware);
		app.get('/x', () => {
			throw new Error('boom');
		});
		app.onError((error, c) => c.json({ message: 'handled-by-app', thrown: String(error) }, 500));

		const response = await app.request('/x');
		expect(await response.json()).toEqual({
			message: 'handled-by-app',
			thrown: 'Error: boom',
		});
	});

	test('uses the registered pattern for a mounted sub-app', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const api = new Hono();
		api.get('/orders/:id', () => {
			throw new Error('mounted exploded');
		});
		const app = new Hono();
		app.use(middleware);
		app.route('/tenants/:tenantId', api);

		const first = await app.request('/tenants/example-one/orders/aa');
		const second = await app.request('/tenants/example-two/orders/bb');
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events);
		expect(events.map((event) => event.request?.route)).toEqual([
			'/tenants/:tenantId/orders/:id',
			'/tenants/:tenantId/orders/:id',
		]);
	});

	test('uses the handler Hono dispatched, not a later overlapping pattern', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const app = new Hono();
		app.use(middleware);
		app.get('/orders/fixed', () => {
			throw new Error('fixed exploded');
		});
		app.get('/orders/:id', () => {
			throw new Error('param exploded');
		});

		const fixed = await app.request('/orders/fixed');
		const parameterized = await app.request('/orders/aa');
		await client.flush(5_000);
		expect(fixed.status).toBe(500);
		expect(parameterized.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap(
				(item) =>
					(item.body as { events: { message?: string; request?: { route?: string } }[] }).events,
			);
		expect(
			events.map((event) => ({ message: event.message, route: event.request?.route })),
		).toEqual([
			{ message: 'fixed exploded', route: '/orders/fixed' },
			{ message: 'param exploded', route: '/orders/:id' },
		]);
	});

	test('keeps the mounted pattern when the sub-app has its own onError', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const api = new Hono();
		api.onError((_error, c) => c.json({ message: 'handled-by-sub-app' }, 500));
		api.get('/orders/:id', () => {
			throw new Error('sub-app exploded');
		});
		const app = new Hono();
		app.use(middleware);
		app.route('/api', api);

		const response = await app.request('/api/orders/9');
		await client.flush(5_000);
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ message: 'handled-by-sub-app' });
		expect(ingestEvent(received)?.request?.route).toBe('/api/orders/:id');
	});

	test('groups parameterized requests by pattern, not by id', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const app = new Hono();
		app.use(middleware);
		app.get('/orders/:id', () => {
			throw new Error('order exploded');
		});

		const first = await app.request('/orders/aa');
		const second = await app.request('/orders/bb');
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events);
		expect(events.map((event) => event.request?.route)).toEqual(['/orders/:id', '/orders/:id']);
	});

	test('falls back to a stable unmatched pattern', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const app = new Hono();
		app.use(middleware);
		app.use(async (_c, _next) => {
			throw new Error('unmatched exploded');
		});

		await app.request('/no-such-route/abc');
		await client.flush(5_000);
		expect(ingestEvent(received)?.request?.route).toBe('*');
	});

	test('does not consume a POST body the handler still reads', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const app = new Hono();
		app.use(middleware);
		app.post('/checkout', async (c) => {
			const body = await c.req.json();
			if (!body || typeof body !== 'object' || !('sku' in body)) {
				return c.body(null, 400);
			}
			throw new Error(`checkout:${String(body.sku)}`);
		});

		const response = await app.request('/checkout', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ sku: 'sku_1' }),
		});
		await client.flush(5_000);
		expect(response.status).toBe(500);
		expect(ingestEvent(received)).toMatchObject({
			message: 'checkout:sku_1',
			request: { method: 'POST', route: '/checkout', status: 500 },
		});
	});

	test('empty, whitespace, and disabled keys stay inert', async () => {
		const listenerSnapshot = () => ({
			unhandledRejection: process.listenerCount('unhandledRejection'),
			uncaughtException: process.listenerCount('uncaughtException'),
			SIGINT: process.listenerCount('SIGINT'),
			SIGTERM: process.listenerCount('SIGTERM'),
			beforeExit: process.listenerCount('beforeExit'),
		});
		const cases: Array<Parameters<typeof RasputinInit>[0]> = [
			{
				dsn: '',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
			},
			{
				dsn: '   ',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
			},
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: '',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
			},
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
				enabled: false,
			},
		];

		for (const options of cases) {
			const { ingestFetch, received } = recordingFetch();
			const before = listenerSnapshot();
			const created = RasputinInit(options, {
				fetch: ingestFetch,
				announceDeploy: true,
			});
			inits.push(created);
			expect(listenerSnapshot()).toEqual(before);
			expect(created.client.getStats().transport.sendAttempts).toBe(0);
			expect(created.client.getStats().recorder.functionCallsObserved).toBe(0);

			const app = new Hono();
			app.use(created.middleware);
			app.get('/x', () => {
				throw new Error('inert-route');
			});
			const response = await app.request('/x');
			expect(response.status).toBe(500);
			created.client.captureException(new Error('inert-manual'));
			await created.client.flush(200);
			await Bun.sleep(20);
			expect(received).toHaveLength(0);
			expect(created.client.getStats().recorder.functionCallsObserved).toBe(0);
			expect(listenerSnapshot()).toEqual(before);
		}
	});

	test('returns client and middleware separately', () => {
		const { ingestFetch } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		expect(typeof client.captureException).toBe('function');
		expect(typeof client.flush).toBe('function');
		expect(typeof client.close).toBe('function');
		expect(typeof middleware).toBe('function');
	});

	test('exposes transport and recorder diagnostics through client.getStats', async () => {
		const { ingestFetch } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const app = new Hono();
		app.use(middleware);
		app.get('/ok', (c) =>
			c.json({
				hasRecorderStats: client.getStats().recorder.activeExecutions > 0,
			}),
		);

		const response = await app.request('/ok');
		expect(await response.json()).toEqual({ hasRecorderStats: true });

		expect(client.getStats()).toEqual({
			transport: {
				queued: 0,
				enqueued: 0,
				droppedIncoming: 0,
				droppedQueued: 0,
				droppedTotal: 0,
				flushesStarted: 0,
				flushesJoined: 0,
				sendAttempts: 0,
				sendRetries: 0,
				batchReplays: 0,
				batchesSucceeded: 0,
				batchesDropped: 0,
				batchesFailed: 0,
				flushTimeouts: 0,
				networkErrors: 0,
				rateLimitedResponses: 0,
				serverErrorResponses: 0,
				lastFailureKind: null,
				lastFailureStatusCode: null,
			},
			recorder: expect.objectContaining({
				successfulExecutionsDiscarded: 1,
				activeExecutions: 0,
				activeEstimatedBytes: 0,
			}),
		});
		expect(client.getStats().recorder).toEqual(client.execution.getStats());
	});

	test('attaches function runtime state to an HTTP error', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = RasputinInit(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
				executionRecorder: { enabled: true, alwaysCaptureValues: true },
			},
			{
				fetch: ingestFetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push({ client, middleware });
		const getUser = client.execution.trace('src/users.ts:getUser', async (id: string) => {
			await Promise.resolve();
			return { id };
		});
		const handleUser = client.execution.trace('src/users.ts:handleUser', async (id: string) => {
			await getUser(id);
			throw new Error('automatic execution failed');
		});
		const app = new Hono();
		app.use(middleware);
		app.get('/users/:id', (c) => handleUser(c.req.param('id')));

		const response = await app.request('/users/usr_8421');
		expect(response.status).toBe(500);
		await client.flush(5_000);
		const state = ingestEvent(received)?.runtime_state;
		const idFor = (name: string) =>
			state?.functions?.find((definition) => definition.name === name)?.functionId;
		expect(state?.execution).toMatchObject({
			kind: 'http',
			request: { method: 'GET', route: '/users/:id', status: 500 },
		});
		expect(state?.events).toMatchObject([
			{ type: 'function_enter', functionId: idFor('handleUser'), args: ['usr_8421'] },
			{ type: 'function_enter', functionId: idFor('getUser'), args: ['usr_8421'] },
			{ type: 'function_exit', callId: 2, returnValue: { __rasputin_type: 'Promise' } },
			{ type: 'function_exit', callId: 1, returnValue: { __rasputin_type: 'Promise' } },
		]);
	});
});
