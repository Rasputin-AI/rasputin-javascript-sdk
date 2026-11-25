import { afterEach, describe, expect, test } from 'bun:test';
import type { ExecutionRecorderOptions } from '@rasputin-ai/node';
import { Elysia } from 'elysia';
import { RasputinInit } from '../src/rasputin-init';

const LOCAL_API = 'http://localhost:3000';

type TestFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Captured = { url: string; body: unknown; authorization: string | null };

const recordingFetch = (): { fetch: TestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const fetch: TestFetch = async (input, init) => {
		received.push({
			url: String(input),
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
			authorization: new Headers(init?.headers).get('authorization'),
		});
		return Response.json({ ok: true });
	};
	return { fetch, received };
};

describe('RasputinInit (Elysia)', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];

	afterEach(async () => {
		while (inits.length) {
			await inits.pop()?.client.close();
		}
	});

	const init = (fetch: TestFetch, executionRecorder?: ExecutionRecorderOptions) => {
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

	test('broken route POSTs an event with method, route pattern, and status', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);

		const app = new Elysia().use(plugin).get('/orders/:id', () => {
			throw new TypeError('order exploded');
		});

		const response = await app.handle(new Request('http://localhost/orders/42'));
		await client.flush(5_000);

		expect(response.status).toBe(500);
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
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const app = new Elysia().use(plugin).get('/plain-error', () => {
			throw new Error('plain handler failed');
		});

		await app.handle(new Request('http://localhost/plain-error'));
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
		const { fetch } = recordingFetch();
		const { plugin } = init(fetch, { enabled: true });
		const app = new Elysia()
			.use(plugin)
			.onError(() => ({ message: 'handled-by-app' }))
			.get('/x', () => {
				throw new Error('boom');
			});

		const response = await app.handle(new Request('http://localhost/x'));
		expect(await response.json()).toEqual({ message: 'handled-by-app' });
	});

	test('plugin is usable as a single .use(plugin) value', async () => {
		const { fetch } = recordingFetch();
		const { plugin } = init(fetch);
		const app = new Elysia().use(plugin).get('/ok', () => 'ok');
		const response = await app.handle(new Request('http://localhost/ok'));
		expect(await response.text()).toBe('ok');
	});

	test('does not consume a request body passed through to another handler', async () => {
		const { fetch } = recordingFetch();
		const { plugin } = init(fetch, { enabled: true });
		const app = new Elysia().use(plugin).all('/api/auth/*', async ({ request }) => request.json());

		const response = await app.handle(
			new Request('http://localhost/api/auth/sign-in/email', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ email: 'user@example.com', password: 'secret' }),
			}),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ email: 'user@example.com', password: 'secret' });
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
			const { fetch, received } = recordingFetch();
			const before = listenerSnapshot();
			const created = RasputinInit(options, {
				fetch,
				announceDeploy: true,
			});
			inits.push(created);
			expect(listenerSnapshot()).toEqual(before);
			expect(created.client.getStats().transport.sendAttempts).toBe(0);
			expect(created.client.getStats().recorder.functionCallsObserved).toBe(0);

			const app = new Elysia().use(created.plugin).get('/x', () => {
				throw new Error('inert-route');
			});
			const response = await app.handle(new Request('http://localhost/x'));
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
		const { fetch } = recordingFetch();
		const { client, plugin } = init(fetch);
		expect(client).toBeDefined();
		expect(plugin).toBeDefined();
		expect(typeof client.captureException).toBe('function');
		expect(typeof client.flush).toBe('function');
		expect(typeof client.close).toBe('function');
	});

	test('exposes transport and recorder diagnostics through client.getStats', async () => {
		const { fetch } = recordingFetch();
		const { client, plugin } = init(fetch);
		const app = new Elysia().use(plugin).get('/ok', ({ rasputin }) => ({
			hasRecorderStats: rasputin.getStats().recorder.activeExecutions > 0,
		}));

		const response = await app.handle(new Request('http://localhost/ok'));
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

	test('preserves background execution metadata when a handled error is captured', async () => {
		const { fetch, received } = recordingFetch();
		const { client } = init(fetch);
		try {
			const scope = client.execution.createScope({ kind: 'job', name: 'sync-wallets' });
			try {
				await scope.run(async () => {
					throw new Error('job failed');
				});
			} catch (error) {
				const observation = scope.observeError(error);
				client.captureException(error, { observation });
				throw error;
			} finally {
				scope.finish();
			}
		} catch {
			// captured above
		}
		await client.flush(5_000);

		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const body = ingest?.body as {
			events: { runtime_state?: { execution: Record<string, unknown> } }[];
		};
		expect(body.events[0]?.runtime_state?.execution).toMatchObject({
			kind: 'job',
			name: 'sync-wallets',
		});
	});

	test('attaches function runtime state to an HTTP error', async () => {
		const { fetch, received } = recordingFetch();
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
				fetch,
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
		const app = new Elysia().use(plugin).get('/users/:id', ({ params }) => handleUser(params.id));

		const response = await app.handle(new Request('http://localhost/users/usr_8421'));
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

	test('keeps concurrent automatic HTTP executions isolated', async () => {
		const { fetch, received } = recordingFetch();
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
				fetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push({ client, plugin });
		const fail = client.execution.trace('src/concurrent.ts:fail', async (id: string) => {
			await new Promise((resolve) => setTimeout(resolve, id === 'slow' ? 10 : 1));
			throw new Error(`failed-${id}`);
		});
		const app = new Elysia().use(plugin).get('/fail/:id', ({ params }) => fail(params.id));

		await Promise.all([
			app.handle(new Request('http://localhost/fail/slow')),
			app.handle(new Request('http://localhost/fail/fast')),
		]);
		await client.flush(5_000);

		const states = received
			.filter((item) => item.url.endsWith('/ingest'))
			.flatMap(
				(item) =>
					(
						item.body as {
							events: { runtime_state?: { executionId: string; events: { args?: unknown[] }[] } }[];
						}
					).events,
			)
			.map((event) => event.runtime_state)
			.filter((state) => state !== undefined);
		expect(states).toHaveLength(2);
		expect(new Set(states.map((state) => state.executionId)).size).toBe(2);
		const capturedIds = states.map((state) => state.events[0]?.args?.[0]).sort();
		expect(capturedIds).toEqual(['fast', 'slow']);
	});

	test('does not announce deploy until the server starts', async () => {
		const { fetch, received } = recordingFetch();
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
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push(created);
		await Bun.sleep(50);
		expect(received.some((item) => item.url.endsWith('/deploy'))).toBe(false);
	});

	test('announces deploy after listen', async () => {
		const { fetch, received } = recordingFetch();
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
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push(created);
		const app = new Elysia().use(created.plugin).get('/status', () => 'ok');
		app.listen({ hostname: '127.0.0.1', port: 0 });
		try {
			await Bun.sleep(80);
			expect(received.some((item) => item.url.endsWith('/deploy'))).toBe(true);
		} finally {
			await app.stop();
		}
	});
});
