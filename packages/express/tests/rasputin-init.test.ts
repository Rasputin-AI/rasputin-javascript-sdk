import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import type { TransportFetch } from '@rasputin-ai/core';
import type { ExecutionRecorderOptions } from '@rasputin-ai/node';
import express, { type NextFunction, type Request, type Response } from 'express';
import { RasputinInit } from '../src/rasputin-init';
import { closeServer, listenExpress } from './listen-express';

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

const appErrorHandler = (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
	res.status(500).json({ message: 'handled-by-app', thrown: String(error) });
};

describe('RasputinInit (Express)', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];
	const servers: Server[] = [];

	afterEach(async () => {
		while (servers.length) {
			const server = servers.pop();
			if (server) await closeServer(server);
		}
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

	const start = async (app: express.Express) => {
		const listening = await listenExpress(app);
		servers.push(listening.server);
		return listening.origin;
	};

	test('broken route POSTs an event with method, route pattern, and status', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const app = express();
		app.use(requestMiddleware);
		app.get('/orders/:id', () => {
			throw new TypeError('order exploded');
		});
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const response = await fetch(`${origin}/orders/42`);
		await client.flush(5_000);

		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({ message: 'handled-by-app' });
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		expect(ingest).toBeDefined();
		expect(ingest?.authorization).toBe('Bearer rdn_test');
		const body = ingest?.body as {
			events: { type: string; message: string; request?: Record<string, unknown> }[];
		};
		expect(body.events).toHaveLength(1);
		expect(body.events[0]).toMatchObject({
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
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const app = express();
		app.use(requestMiddleware);
		app.get('/plain-error', () => {
			throw new Error('plain handler failed');
		});
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		await fetch(`${origin}/plain-error`);
		await client.flush(5_000);

		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: { runtime_state?: { execution: Record<string, unknown>; events: unknown[] } }[];
		};
		expect(body.events[0]?.runtime_state).toMatchObject({
			execution: {
				kind: 'http',
				request: { method: 'GET', route: '/plain-error', status: 500 },
			},
			events: [],
		});
	});

	test('does not replace the app error response', async () => {
		const { ingestFetch } = recordingFetch();
		const { requestMiddleware, errorMiddleware } = init(ingestFetch, { enabled: true });
		const app = express();
		app.use(requestMiddleware);
		app.get('/x', () => {
			throw new Error('boom');
		});
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const response = await fetch(`${origin}/x`);
		expect(await response.json()).toEqual({
			message: 'handled-by-app',
			thrown: 'Error: boom',
		});
	});

	test('uses the registered leaf pattern for a mounted router', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const router = express.Router();
		router.get('/users/:id', () => {
			throw new Error('mounted exploded');
		});
		const app = express();
		app.use(requestMiddleware);
		app.use('/api', router);
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const response = await fetch(`${origin}/api/users/9`);
		await client.flush(5_000);
		expect(response.status).toBe(500);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: { request?: { route?: string } }[];
		};
		expect(body.events[0]?.request?.route).toBe('/users/:id');
	});

	test('groups parameterized router mounts by pattern, not by id', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const router = express.Router();
		router.get('/orders/:orderId', () => {
			throw new Error('tenant order exploded');
		});
		const app = express();
		app.use(requestMiddleware);
		app.use('/tenants/:tenantId', router);
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const first = await fetch(`${origin}/tenants/example-one/orders/aa`);
		const second = await fetch(`${origin}/tenants/example-two/orders/bb`);
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events);
		expect(events).toHaveLength(2);
		expect(events.map((event) => event.request?.route)).toEqual([
			'/orders/:orderId',
			'/orders/:orderId',
		]);
	});

	test('does not put nested mount ids into route labels', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const items = express.Router();
		items.get('/items/:itemId', () => {
			throw new Error('nested exploded');
		});
		const accounts = express.Router();
		accounts.use('/projects/:projectId', items);
		const app = express();
		app.use(requestMiddleware);
		app.use('/accounts/:accountId', accounts);
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const first = await fetch(`${origin}/accounts/acct-one/projects/proj-a/items/i1`);
		const second = await fetch(`${origin}/accounts/acct-two/projects/proj-a/items/i2`);
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events);
		expect(events.map((event) => event.request?.route)).toEqual([
			'/items/:itemId',
			'/items/:itemId',
		]);
	});

	test('does not put parent mount ids through a static nested router', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const items = express.Router();
		items.get('/items/:itemId', () => {
			throw new Error('static nested exploded');
		});
		const accounts = express.Router();
		accounts.use('/api', items);
		const app = express();
		app.use(requestMiddleware);
		app.use('/accounts/:accountId', accounts);
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const first = await fetch(`${origin}/accounts/acct-one/api/items/i1`);
		const second = await fetch(`${origin}/accounts/acct-two/api/items/i2`);
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events);
		expect(events.map((event) => event.request?.route)).toEqual([
			'/items/:itemId',
			'/items/:itemId',
		]);
	});

	test('does not put encoded mount ids into route labels', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const router = express.Router();
		router.get('/orders/:orderId', () => {
			throw new Error('encoded exploded');
		});
		const app = express();
		app.use(requestMiddleware);
		app.use('/tenants/:tenantId', router);
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const tenantId = 'acme corp';
		const response = await fetch(`${origin}/tenants/${encodeURIComponent(tenantId)}/orders/aa`);
		await client.flush(5_000);
		expect(response.status).toBe(500);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: { request?: { route?: string } }[];
		};
		expect(body.events[0]?.request?.route).toBe('/orders/:orderId');
	});

	test('attributes errors to the route that handled the request after next(route)', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const app = express();
		app.use(requestMiddleware);
		app.get('/skip/:id', (_req, _res, next) => {
			next('route');
		});
		app.get('/skip/fixed', () => {
			throw new Error('fixed exploded');
		});
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const response = await fetch(`${origin}/skip/fixed`);
		await client.flush(5_000);
		expect(response.status).toBe(500);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: { message?: string; request?: { route?: string } }[];
		};
		expect(body.events[0]?.message).toBe('fixed exploded');
		expect(body.events[0]?.request?.route).toBe('/skip/fixed');
	});

	test('attributes errors to an array path registered after next(route)', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const app = express();
		app.use(requestMiddleware);
		app.get('/skip/:id', (_req, _res, next) => {
			next('route');
		});
		app.get(['/skip/fixed'], () => {
			throw new Error('fixed array exploded');
		});
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const response = await fetch(`${origin}/skip/fixed`);
		await client.flush(5_000);
		expect(response.status).toBe(500);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: { message?: string; request?: { route?: string } }[];
		};
		expect(body.events[0]?.message).toBe('fixed array exploded');
		expect(body.events[0]?.request?.route).toBe('/skip/fixed');
	});

	test('does not put prefix-style mount ids into route labels', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const settings = express.Router();
		settings.get('/settings', () => {
			throw new Error('org settings exploded');
		});
		const app = express();
		app.use(requestMiddleware);
		app.use('/org-:orgId', settings);
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const first = await fetch(`${origin}/org-alpha/settings`);
		const second = await fetch(`${origin}/org-beta/settings`);
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events);
		expect(events.map((event) => event.request?.route)).toEqual(['/settings', '/settings']);
	});

	test('does not put wildcard mount segments into route labels', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const reports = express.Router();
		reports.get('/', () => {
			throw new Error('file report exploded');
		});
		const app = express();
		app.use(requestMiddleware);
		app.use('/files/*path', reports);
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const first = await fetch(`${origin}/files/tenant-a/report`);
		const second = await fetch(`${origin}/files/tenant-b/report`);
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events);
		expect(events.map((event) => event.request?.route)).toEqual(['/', '/']);
	});

	test('does not put regex mount matches into route labels', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const settings = express.Router();
		settings.get('/settings', () => {
			throw new Error('regex org exploded');
		});
		const app = express();
		app.use(requestMiddleware);
		app.use(/^\/org-[^/]+/, settings);
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const first = await fetch(`${origin}/org-tenant-a/settings`);
		const second = await fetch(`${origin}/org-tenant-b/settings`);
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events);
		expect(events.map((event) => event.request?.route)).toEqual(['/settings', '/settings']);
	});

	test('attributes errors to the named route after skipping a regex route', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const app = express();
		app.use(requestMiddleware);
		app.get('/skip/:id', (_req, _res, next) => {
			next('route');
		});
		app.get(/^\/skip\/fixed$/, (_req, _res, next) => {
			next('route');
		});
		app.get('/skip/:id', () => {
			throw new Error('final named exploded');
		});
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const response = await fetch(`${origin}/skip/fixed`);
		await client.flush(5_000);
		expect(response.status).toBe(500);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: { message?: string; request?: { route?: string } }[];
		};
		expect(body.events[0]?.message).toBe('final named exploded');
		expect(body.events[0]?.request?.route).toBe('/skip/:id');
	});

	test('falls back to a stable unmatched pattern', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const app = express();
		app.use(requestMiddleware);
		app.use((_req, _res, next) => {
			next(new Error('unmatched exploded'));
		});
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		await fetch(`${origin}/no-such-route/abc`);
		await client.flush(5_000);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: { request?: { route?: string } }[];
		};
		expect(body.events[0]?.request?.route).toBe('*');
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

			const app = express();
			app.use(created.requestMiddleware);
			app.get('/x', () => {
				throw new Error('inert-route');
			});
			app.use(created.errorMiddleware);
			const origin = await start(app);
			const response = await fetch(`${origin}/x`);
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
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		expect(typeof client.captureException).toBe('function');
		expect(typeof client.flush).toBe('function');
		expect(typeof client.close).toBe('function');
		expect(requestMiddleware.length).toBe(3);
		expect(errorMiddleware.length).toBe(4);
	});

	test('exposes transport and recorder diagnostics through client.getStats', async () => {
		const { ingestFetch } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const app = express();
		app.use(requestMiddleware);
		app.get('/ok', (_req, res) => {
			res.json({
				hasRecorderStats: client.getStats().recorder.activeExecutions > 0,
			});
		});
		app.use(errorMiddleware);

		const origin = await start(app);
		const response = await fetch(`${origin}/ok`);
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
		const { client, requestMiddleware, errorMiddleware } = RasputinInit(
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
		inits.push({ client, requestMiddleware, errorMiddleware });
		const getUser = client.execution.trace('src/users.ts:getUser', async (id: string) => {
			await Promise.resolve();
			return { id };
		});
		const handleUser = client.execution.trace('src/users.ts:handleUser', async (id: string) => {
			await getUser(id);
			throw new Error('automatic execution failed');
		});
		const app = express();
		app.use(requestMiddleware);
		app.get('/users/:id', async (req) => handleUser(String(req.params.id)));
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const origin = await start(app);
		const response = await fetch(`${origin}/users/usr_8421`);
		expect(response.status).toBe(500);
		await client.flush(5_000);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: {
				message: string;
				runtime_state?: {
					execution: Record<string, unknown>;
					functions: Array<{ functionId: string; name: string }>;
					events: unknown[];
				};
			}[];
		};
		const state = body.events[0]?.runtime_state;
		const idFor = (name: string) =>
			state?.functions.find((definition) => definition.name === name)?.functionId;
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
