import { afterEach, describe, expect, test } from 'bun:test';
import type { TransportFetch } from '@rasputin-ai/core';
import { Hono } from 'hono';
import { RasputinInit } from '../src/rasputin-init';

const LOCAL_API = 'http://localhost:3000';

type IngestFetch = TransportFetch;
type Captured = { url: string; body: unknown };

const recordingFetch = (): { ingestFetch: IngestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const ingestFetch: IngestFetch = async (input, init) => {
		received.push({
			url: String(input),
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
		});
		return Response.json({ ok: true });
	};
	return { ingestFetch, received };
};

const enterArgs = (received: Captured[], message: string, functionName?: string) => {
	const ingest = received.find((item) => item.url.endsWith('/ingest'));
	const event = (
		ingest?.body as {
			events?: Array<{
				message?: string;
				request?: { route?: string };
				runtime_state?: {
					captureProfile?: { functionValues?: string };
					functions?: Array<{ functionId?: string; name?: string }>;
					events?: Array<{
						type?: string;
						functionId?: string;
						args?: unknown;
						argsOmitted?: boolean;
					}>;
				};
			}>;
		} | null
	)?.events?.find((item) => item.message === message);
	const functionId = functionName
		? event?.runtime_state?.functions?.find((definition) => definition.name === functionName)
				?.functionId
		: undefined;
	const enter = event?.runtime_state?.events?.find(
		(item) =>
			item.type === 'function_enter' &&
			(functionId === undefined || item.functionId === functionId),
	);
	return { event, enter };
};

describe('Hono adaptive recording', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];

	afterEach(async () => {
		while (inits.length) {
			await inits.pop()?.client.close();
		}
	});

	const init = (ingestFetch: IngestFetch) => {
		const created = RasputinInit(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
				executionRecorder: {
					dynamicFullCaptureDurationMs: 60_000,
				},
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

	test('a 500 handler throw activates later matching requests', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const boom = client.execution.trace('src/http.ts:boom', (id: string) => {
			throw new Error(`boom:${id}`);
		});
		const app = new Hono();
		app.use(middleware);
		app.get('/orders/:id', (c) => boom(c.req.param('id')));
		app.onError((_error, c) => c.json({ message: 'handled-by-app' }, 500));

		expect((await app.request('/orders/first')).status).toBe(500);
		await client.flush(5_000);
		const first = enterArgs(received, 'boom:first');
		expect(first.event?.runtime_state?.captureProfile?.functionValues).toBe('none');
		expect(first.enter?.argsOmitted).toBe(true);
		expect(client.getStats().recorder.adaptiveActivations).toBe(1);

		received.length = 0;
		expect((await app.request('/orders/second')).status).toBe(500);
		await client.flush(5_000);
		const second = enterArgs(received, 'boom:second');
		expect(second.enter?.args).toEqual(['second']);
	});

	test('HTTP 4xx from the app error handler does not activate later matching requests', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const reject = client.execution.trace('src/http.ts:reject', (id: string) => {
			throw new Error(`bad:${id}`);
		});
		const app = new Hono();
		app.use(middleware);
		app.get('/login/:id', (c) => reject(c.req.param('id')));
		app.onError((_error, c) => c.json({ message: 'bad request' }, 400));

		expect((await app.request('/login/first')).status).toBe(400);
		expect(client.getStats().recorder.adaptiveActivations).toBe(0);
		received.length = 0;
		expect((await app.request('/login/second')).status).toBe(400);
		await client.flush(5_000);
		expect(client.getStats().recorder.adaptiveActivations).toBe(0);
		const second = enterArgs(received, 'bad:second');
		expect(second.enter?.argsOmitted).toBe(true);
	});

	test('an active parameterized route does not capture catch-all handler arguments', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = init(ingestFetch);
		const boom = client.execution.trace('src/http.ts:boom', (id: string) => {
			throw new Error(`boom:${id}`);
		});
		const fallback = client.execution.trace('src/http.ts:fallback', (path: string) => {
			throw new Error(`fallback:${path}`);
		});

		const activator = new Hono();
		activator.use(middleware);
		activator.get('/orders/:id', (c) => boom(c.req.param('id')));
		activator.onError((_error, c) => c.json({ message: 'handled-by-app' }, 500));
		expect((await activator.request('/orders/first')).status).toBe(500);
		await client.flush(5_000);
		expect(client.getStats().recorder.adaptiveActivations).toBe(1);
		received.length = 0;

		const app = new Hono();
		app.use(middleware);
		app.get('*', (c) => fallback(c.req.path));
		app.get('/orders/:id', (c) => boom(c.req.param('id')));
		app.onError((_error, c) => c.json({ message: 'handled-by-app' }, 500));
		expect((await app.request('/orders/leaked')).status).toBe(500);
		await client.flush(5_000);
		const leaked = enterArgs(received, 'fallback:/orders/leaked', 'fallback');
		expect(leaked.event?.request?.route).toBe('*');
		expect(leaked.enter?.argsOmitted).toBe(true);
		expect(leaked.enter?.args).toBeUndefined();
	});
});
