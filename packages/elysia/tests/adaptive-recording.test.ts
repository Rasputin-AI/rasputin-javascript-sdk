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

const enterArgs = (received: Captured[], message: string, functionName?: string) => {
	const ingest = received.find((item) => item.url.endsWith('/ingest'));
	const event = (
		ingest?.body as {
			events?: Array<{
				message?: string;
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

describe('Elysia adaptive recording', () => {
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
				executionRecorder: {
					adaptive: { enabled: true, fullCaptureDurationMs: 60_000 },
				},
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

	test('a 500 wrap throw activates later matching requests', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const boom = client.execution.trace('src/http.ts:boom', (id: string) => {
			throw new Error(`boom:${id}`);
		});
		const app = new Elysia().use(plugin).get('/orders/:id', ({ params }) => boom(params.id));
		expect((await app.handle(new Request('http://localhost/orders/first'))).status).toBe(500);
		await client.flush(5_000);
		const first = enterArgs(received, 'boom:first');
		expect(first.event?.runtime_state?.captureProfile?.functionValues).toBe('none');
		expect(first.enter?.argsOmitted).toBe(true);
		expect(client.getStats().recorder.adaptiveActivations).toBe(1);

		received.length = 0;
		expect((await app.handle(new Request('http://localhost/orders/second'))).status).toBe(500);
		await client.flush(5_000);
		const second = enterArgs(received, 'boom:second');
		expect(second.enter?.args).toEqual(['second']);
	});

	test('onRequest instrumentation does not block later full capture', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const touch = client.execution.trace('src/http.ts:touch', () => 'ok');
		const boom = client.execution.trace('src/http.ts:boom', (id: string) => {
			throw new Error(`boom:${id}`);
		});
		const app = new Elysia()
			.use(plugin)
			.onRequest(() => {
				touch();
			})
			.get('/orders/:id', ({ params }) => boom(params.id));
		expect((await app.handle(new Request('http://localhost/orders/first'))).status).toBe(500);
		await client.flush(5_000);
		expect(client.getStats().recorder.adaptiveActivations).toBe(1);
		received.length = 0;
		expect((await app.handle(new Request('http://localhost/orders/second'))).status).toBe(500);
		await client.flush(5_000);
		const second = enterArgs(received, 'boom:second', 'boom');
		expect(second.enter?.args).toEqual(['second']);
	});

	test('HTTP 4xx does not activate later matching requests', async () => {
		const { fetch, received } = recordingFetch();
		const { client, plugin } = init(fetch);
		const reject = client.execution.trace('src/http.ts:reject', (id: string) => {
			throw new Error(`bad:${id}`);
		});
		const app = new Elysia().use(plugin).get('/login/:id', ({ params, set }) => {
			set.status = 400;
			return reject(params.id);
		});
		expect((await app.handle(new Request('http://localhost/login/first'))).status).toBe(400);
		expect(client.getStats().recorder.adaptiveActivations).toBe(0);
		received.length = 0;
		expect((await app.handle(new Request('http://localhost/login/second'))).status).toBe(400);
		await client.flush(5_000);
		expect(client.getStats().recorder.adaptiveActivations).toBe(0);
		const second = enterArgs(received, 'bad:second');
		expect(second.enter?.argsOmitted).toBe(true);
	});
});
