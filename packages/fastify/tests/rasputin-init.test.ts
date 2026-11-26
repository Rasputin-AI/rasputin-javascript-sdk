import { afterEach, describe, expect, test } from 'bun:test';
import type { TransportFetch } from '@rasputin-ai/core';
import type { ExecutionRecorderOptions } from '@rasputin-ai/node';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { RasputinInit } from '../src/rasputin-init';
import { closeFastify, listenFastify } from './listen-fastify';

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
					input?: unknown;
				};
			}>;
		} | null
	)?.events?.[0];
};

const appErrorHandler = (error: Error, _request: unknown, reply: FastifyReply) => {
	reply.status(500).send({ message: 'handled-by-app', thrown: String(error) });
};

describe('RasputinInit (Fastify)', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];
	const apps: FastifyInstance[] = [];

	afterEach(async () => {
		while (apps.length) {
			const app = apps.pop();
			if (app) await closeFastify(app);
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

	const start = async (setup: (app: FastifyInstance) => Promise<void>) => {
		const app = Fastify({ logger: false });
		apps.push(app);
		await setup(app);
		const listening = await listenFastify(app);
		return listening.origin;
	};

	test('broken route POSTs an event with method, route pattern, and status', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, plugin } = init(ingestFetch);
		const origin = await start(async (app) => {
			await app.register(plugin);
			app.get('/orders/:id', async () => {
				throw new TypeError('order exploded');
			});
			app.setErrorHandler(appErrorHandler);
		});

		const response = await fetch(`${origin}/orders/42`);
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

	test('calls a thenable route handler once and keeps the app error response', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, plugin } = init(ingestFetch);
		let calls = 0;
		const origin = await start(async (app) => {
			await app.register(plugin);
			app.get('/payload', function payloadHandler() {
				calls += 1;
				if (calls === 1) {
					return {
						// biome-ignore lint/suspicious/noThenProperty: Fastify inspects `.then` on handler results.
						get then() {
							throw new Error('then exploded');
						},
					};
				}
				return { ok: true };
			});
			app.setErrorHandler((_error: Error, _request, reply: FastifyReply) => {
				reply.status(503).send({ message: 'handled-by-app' });
			});
		});

		const response = await fetch(`${origin}/payload`);
		await client.flush(5_000);

		expect(calls).toBe(1);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ message: 'handled-by-app' });
		expect(ingestEvent(received)).toMatchObject({
			message: 'then exploded',
			request: { method: 'GET', route: '/payload', status: 503 },
		});
	});

	test('does not replace the app error response', async () => {
		const { ingestFetch } = recordingFetch();
		const { plugin } = init(ingestFetch, { enabled: true });
		const origin = await start(async (app) => {
			await app.register(plugin);
			app.get('/x', async () => {
				throw new Error('boom');
			});
			app.setErrorHandler(appErrorHandler);
		});

		const response = await fetch(`${origin}/x`);
		expect(await response.json()).toEqual({
			message: 'handled-by-app',
			thrown: 'Error: boom',
		});
	});

	test('records root and nested plugin routes from one register()', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, plugin } = init(ingestFetch);
		const origin = await start(async (app) => {
			await app.register(plugin);
			app.get('/health', async () => {
				throw new Error('root exploded');
			});
			await app.register(
				async (nested) => {
					nested.get('/users/:id', async () => {
						throw new Error('nested exploded');
					});
				},
				{ prefix: '/api' },
			);
			app.setErrorHandler(appErrorHandler);
		});

		const root = await fetch(`${origin}/health`);
		const nested = await fetch(`${origin}/api/users/9`);
		await client.flush(5_000);
		expect(root.status).toBe(500);
		expect(nested.status).toBe(500);
		const events = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap(
				(item) =>
					(item.body as { events: { message?: string; request?: { route?: string } }[] }).events,
			);
		expect(
			events.map((event) => ({ message: event.message, route: event.request?.route })),
		).toEqual([
			{ message: 'root exploded', route: '/health' },
			{ message: 'nested exploded', route: '/api/users/:id' },
		]);
	});

	test('groups parameterized nested routes by pattern, not by id', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, plugin } = init(ingestFetch);
		const origin = await start(async (app) => {
			await app.register(plugin);
			await app.register(
				async (nested) => {
					nested.get('/orders/:orderId', async () => {
						throw new Error('tenant order exploded');
					});
				},
				{ prefix: '/tenants/:tenantId' },
			);
			app.setErrorHandler(appErrorHandler);
		});

		const first = await fetch(`${origin}/tenants/example-one/orders/aa`);
		const second = await fetch(`${origin}/tenants/example-two/orders/bb`);
		await client.flush(5_000);
		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		const routes = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap((item) => (item.body as { events: { request?: { route?: string } }[] }).events)
			.map((event) => event.request?.route);
		expect(routes).toEqual([
			'/tenants/:tenantId/orders/:orderId',
			'/tenants/:tenantId/orders/:orderId',
		]);
		expect(routes.join('\0')).not.toContain('example-one');
		expect(routes.join('\0')).not.toContain('example-two');
	});

	test('falls back to a stable unmatched pattern', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, plugin } = init(ingestFetch);
		const origin = await start(async (app) => {
			await app.register(plugin);
			app.setNotFoundHandler(() => {
				throw new Error('unmatched exploded');
			});
			app.setErrorHandler(appErrorHandler);
		});

		await fetch(`${origin}/no-such-route/abc`);
		await client.flush(5_000);
		expect(ingestEvent(received)?.request?.route).toBe('*');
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

			const origin = await start(async (app) => {
				await app.register(created.plugin);
				app.get('/x', async () => {
					throw new Error('inert-route');
				});
			});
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

	test('returns client and plugin separately', () => {
		const { ingestFetch } = recordingFetch();
		const { client, plugin } = init(ingestFetch);
		expect(typeof client.captureException).toBe('function');
		expect(typeof client.flush).toBe('function');
		expect(typeof client.close).toBe('function');
		expect(typeof plugin).toBe('function');
		expect(Object.getOwnPropertyDescriptor(plugin, Symbol.for('plugin-meta'))?.value).toEqual({
			name: 'rasputin',
			fastify: '>=5.12.8 <6',
		});
	});

	test('exposes transport and recorder diagnostics through client.getStats', async () => {
		const { ingestFetch } = recordingFetch();
		const { client, plugin } = init(ingestFetch);
		const origin = await start(async (app) => {
			await app.register(plugin);
			app.get('/ok', async () => ({
				hasRecorderStats: client.getStats().recorder.activeExecutions > 0,
			}));
		});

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
		const { client, plugin } = RasputinInit(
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
		inits.push({ client, plugin });
		const getUser = client.execution.trace('src/users.ts:getUser', async (id: string) => {
			await Promise.resolve();
			return { id };
		});
		const handleUser = client.execution.trace('src/users.ts:handleUser', async (id: string) => {
			await getUser(id);
			throw new Error('automatic execution failed');
		});
		const origin = await start(async (app) => {
			await app.register(plugin);
			app.get<{ Params: { id: string } }>('/users/:id', async (request) =>
				handleUser(request.params.id),
			);
			app.setErrorHandler(appErrorHandler);
		});

		const response = await fetch(`${origin}/users/usr_8421`);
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
