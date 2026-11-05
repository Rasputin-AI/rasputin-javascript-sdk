import { afterEach, describe, expect, test } from 'bun:test';
import { runtimeStateUnavailable } from '@rasputin-ai/core';
import type { RequestEvent } from '@sveltejs/kit';
import { node } from '../src/runtime/node';
import { rasputinServerHooks } from '../src/server/hooks';
import type { ServerRuntime } from '../src/shared/server-runtime';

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

const fakeEvent = (route: string, method = 'GET', request?: Request): RequestEvent =>
	({
		request: request ?? new Request(`http://localhost${route}`, { method }),
		route: { id: route },
	}) as RequestEvent;

const ingestEvents = (received: Captured[]) => {
	const ingest = received.find((item) => item.url.endsWith('/ingest'));
	return (
		(
			ingest?.body as {
				events?: Array<{
					message?: string;
					request?: { route?: string; status?: number };
					runtime_state?: {
						executionId?: string;
						execution?: { request?: { route?: string } };
					};
				}>;
			} | null
		)?.events ?? []
	);
};

describe('SvelteKit observation capture', () => {
	const runtimes: ServerRuntime[] = [];

	afterEach(async () => {
		while (runtimes.length) {
			await runtimes.pop()?.close();
		}
	});

	const start = (fetch: TestFetch) => {
		const server = node(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
				logSuccess: false,
			},
			{
				fetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
			},
		);
		runtimes.push(server);
		return rasputinServerHooks({ server, building: false, capture: true });
	};

	const reportDuringResolve = async (
		hooks: ReturnType<typeof rasputinServerHooks>,
		event: RequestEvent,
		error: unknown,
		handleErrorEvent: RequestEvent = event,
	) => {
		await hooks.handle({
			event,
			resolve: async () => {
				await hooks.handleError({
					error,
					event: handleErrorEvent,
					status: 500,
					message: 'Internal Error',
				});
				return new Response('error', { status: 500 });
			},
		});
	};

	test('handleError captures when process-global handlers stay off', async () => {
		const rasputinListener = Symbol.for('rasputin.process.listener.v1');
		const before = process
			.listeners('uncaughtException')
			.filter((listener) => rasputinListener in listener).length;
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		expect(
			process.listeners('uncaughtException').filter((listener) => rasputinListener in listener)
				.length,
		).toBe(before);
		const event = fakeEvent('/orders');
		await reportDuringResolve(hooks, event, new Error('handle-error-default'));
		await runtimes.at(-1)?.flush(5_000);
		const reported = ingestEvents(received).find((item) => item.message === 'handle-error-default');
		expect(reported?.runtime_state?.executionId).toBeTruthy();
		expect(reported?.request?.route).toBe('/orders');
	});

	test('handleError during resolve observes the exact request scope', async () => {
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		const left = fakeEvent('/left');
		const right = fakeEvent('/right');
		await hooks.handle({
			event: left,
			resolve: async () => {
				const rightRun = hooks.handle({
					event: right,
					resolve: async () => new Response('ok'),
				});
				await hooks.handleError({
					error: new Error('left-boom'),
					event: left,
					status: 500,
					message: 'Internal Error',
				});
				await rightRun;
				return new Response('error', { status: 500 });
			},
		});
		await runtimes.at(-1)?.flush(5_000);
		const event = ingestEvents(received).find((item) => item.message === 'left-boom');
		expect(event?.request?.route).toBe('/left');
		expect(event?.runtime_state?.executionId).toBeTruthy();
		expect(event?.runtime_state?.execution?.request?.route).toBe('/left');
	});

	test('a cloned event with a unique Request still attaches the original execution', async () => {
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		const event = fakeEvent('/traced');
		await reportDuringResolve(hooks, event, new Error('traced-boom'), {
			...event,
			tracing: { enabled: false },
		} as RequestEvent);
		await runtimes.at(-1)?.flush(5_000);
		const reported = ingestEvents(received).find((item) => item.message === 'traced-boom');
		expect(reported?.runtime_state?.executionId).toBeTruthy();
		expect(reported?.runtime_state?.execution?.request?.route).toBe('/traced');
	});

	test('a cloned event with an ambiguous reused Request stays exception-only', async () => {
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		const request = new Request('http://localhost/shared');
		const left = fakeEvent('/left', 'GET', request);
		const right = fakeEvent('/right', 'GET', request);
		await hooks.handle({ event: left, resolve: async () => new Response('ok') });
		await hooks.handle({ event: right, resolve: async () => new Response('ok') });
		await hooks.handleError({
			error: new Error('cloned-left'),
			event: { ...left, tracing: { enabled: false } } as RequestEvent,
			status: 500,
			message: 'Internal Error',
		});
		await runtimes.at(-1)?.flush(5_000);
		const reported = ingestEvents(received).find((item) => item.message === 'cloned-left');
		expect(reported).toBeDefined();
		expect(reported?.runtime_state).toBeUndefined();
		expect(reported?.request?.route).toBe('/left');
	});

	test('missing request scope reports the exception without runtime state', async () => {
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		await hooks.handleError({
			error: new Error('orphan'),
			event: fakeEvent('/missing-scope'),
			status: 500,
			message: 'Internal Error',
		});
		await runtimes.at(-1)?.flush(5_000);
		const event = ingestEvents(received).find((item) => item.message === 'orphan');
		expect(event).toBeDefined();
		expect(event?.runtime_state).toBeUndefined();
		expect(event?.request?.route).toBe('/missing-scope');
	});

	test('concurrent identical routes stay independent', async () => {
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		const left = fakeEvent('/same');
		const right = fakeEvent('/same');
		await Promise.all([
			reportDuringResolve(hooks, left, new Error('same-left')),
			reportDuringResolve(hooks, right, new Error('same-right')),
		]);
		await runtimes.at(-1)?.flush(5_000);
		const leftEvent = ingestEvents(received).find((item) => item.message === 'same-left');
		const rightEvent = ingestEvents(received).find((item) => item.message === 'same-right');
		expect(leftEvent?.runtime_state?.executionId).toBeTruthy();
		expect(rightEvent?.runtime_state?.executionId).toBeTruthy();
		expect(leftEvent?.runtime_state?.executionId).not.toBe(rightEvent?.runtime_state?.executionId);
	});

	test('the same Error in two request scopes stays independent', async () => {
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		const shared = new Error('shared-kit');
		const left = fakeEvent('/shared-left');
		const right = fakeEvent('/shared-right');
		await Promise.all([
			reportDuringResolve(hooks, left, shared),
			reportDuringResolve(hooks, right, shared),
		]);
		await runtimes.at(-1)?.flush(5_000);
		const events = ingestEvents(received).filter((item) => item.message === 'shared-kit');
		expect(events).toHaveLength(2);
		expect(events[0]?.runtime_state?.executionId).toBeTruthy();
		expect(events[1]?.runtime_state?.executionId).toBeTruthy();
		expect(events[0]?.runtime_state?.executionId).not.toBe(events[1]?.runtime_state?.executionId);
	});

	test('a primitive throw during resolve still attaches the exact execution', async () => {
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		await reportDuringResolve(hooks, fakeEvent('/primitive'), 'primitive-boom');
		await runtimes.at(-1)?.flush(5_000);
		const event = ingestEvents(received).find((item) => item.message === 'primitive-boom');
		expect(event?.runtime_state?.executionId).toBeTruthy();
		expect(event?.runtime_state?.execution?.request?.route).toBe('/primitive');
	});

	test('delayed handleError after a successful handle is exception-only', async () => {
		const { fetch, received } = recordingFetch();
		const hooks = start(fetch);
		const event = fakeEvent('/delayed');
		await hooks.handle({ event, resolve: async () => new Response('ok') });
		await hooks.handle({
			event: fakeEvent('/other'),
			resolve: async () => new Response('ok'),
		});
		await hooks.handleError({
			error: new Error('late-kit'),
			event,
			status: 500,
			message: 'Internal Error',
		});
		await runtimes.at(-1)?.flush(5_000);
		const reported = ingestEvents(received).find((item) => item.message === 'late-kit');
		expect(reported).toBeDefined();
		expect(reported?.runtime_state).toBeUndefined();
		expect(reported?.request?.route).toBe('/delayed');
	});

	test('explicit unavailable on the runtime capture path is terminal', async () => {
		const { fetch, received } = recordingFetch();
		const server = node(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
				logSuccess: false,
			},
			{
				fetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
			},
		);
		runtimes.push(server);
		server.start({ capture: true });
		const scope = server.createRequestScope({ method: 'GET', route: '/hidden' });
		const observation = scope.observeError(new Error('hidden'));
		scope.finish({ status: 500 });
		server.captureException(new Error('hidden'), {
			observation,
			runtimeState: runtimeStateUnavailable,
			request: { method: 'GET', route: '/hidden', status: 500 },
		});
		await server.flush(5_000);
		const event = ingestEvents(received).find((item) => item.message === 'hidden');
		expect(event).toBeDefined();
		expect(event?.runtime_state).toBeUndefined();
	});
});
