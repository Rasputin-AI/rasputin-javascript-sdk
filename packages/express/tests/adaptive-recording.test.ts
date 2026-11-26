import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { gunzipSync } from 'node:zlib';
import type { TransportFetch } from '@rasputin-ai/core';
import express, { type NextFunction, type Request, type Response } from 'express';
import { RasputinInit } from '../src/rasputin-init';
import { closeServer, listenExpress } from './listen-express';

const LOCAL_API = 'http://localhost:3000';

type IngestFetch = TransportFetch;
type Captured = { url: string; body: unknown };

const parseBody = (raw: RequestInit['body']) => {
	if (raw === undefined || raw === null) return null;
	if (typeof raw === 'string') return JSON.parse(raw);
	if (raw instanceof Uint8Array) {
		const encoded = Buffer.from(raw);
		const json =
			encoded[0] === 0x1f && encoded[1] === 0x8b
				? gunzipSync(encoded).toString('utf8')
				: encoded.toString('utf8');
		return JSON.parse(json);
	}
	return { binary: true };
};

const recordingFetch = (): { ingestFetch: IngestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const ingestFetch: IngestFetch = async (input, init) => {
		received.push({
			url: String(input),
			body: parseBody(init?.body),
		});
		if (String(input).endsWith('/sync')) {
			return Response.json({
				server_time: new Date().toISOString(),
				activations: [],
				sessions: [],
			});
		}
		if (
			String(input).includes('/ingest/functionMetrics') ||
			String(input).includes('/ingest/executionMetrics')
		) {
			return new Response(null, { status: 204 });
		}
		return Response.json({ ok: true });
	};
	return { ingestFetch, received };
};

const executionKeysOf = (received: Captured[], path: string): string[] => {
	const keys: string[] = [];
	for (const item of received) {
		if (!item.url.includes(path) || !item.body || typeof item.body !== 'object') continue;
		if (!('execution_types' in item.body) || !Array.isArray(item.body.execution_types)) continue;
		for (const entry of item.body.execution_types) {
			if (
				entry &&
				typeof entry === 'object' &&
				'execution_key' in entry &&
				typeof entry.execution_key === 'string'
			) {
				keys.push(entry.execution_key);
			}
		}
	}
	return keys;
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

describe('Express adaptive recording', () => {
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
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const boom = client.execution.trace('src/http.ts:boom', (id: string) => {
			throw new Error(`boom:${id}`);
		});
		const app = express();
		app.use(requestMiddleware);
		app.get('/orders/:id', (req) => boom(String(req.params.id)));
		app.use(errorMiddleware);
		app.use((_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
			res.status(500).json({ message: 'handled-by-app' });
		});

		const listening = await listenExpress(app);
		servers.push(listening.server);
		expect((await fetch(`${listening.origin}/orders/first`)).status).toBe(500);
		await client.flush(5_000);
		const first = enterArgs(received, 'boom:first');
		expect(first.event?.runtime_state?.captureProfile?.functionValues).toBe('none');
		expect(first.enter?.argsOmitted).toBe(true);
		expect(client.getStats().recorder.adaptiveActivations).toBe(1);

		received.length = 0;
		expect((await fetch(`${listening.origin}/orders/second`)).status).toBe(500);
		await client.flush(5_000);
		const second = enterArgs(received, 'boom:second');
		expect(second.enter?.args).toEqual(['second']);
	});

	test('HTTP 4xx from the app error handler does not activate later matching requests', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, requestMiddleware, errorMiddleware } = init(ingestFetch);
		const reject = client.execution.trace('src/http.ts:reject', (id: string) => {
			throw new Error(`bad:${id}`);
		});
		const app = express();
		app.use(requestMiddleware);
		app.get('/login/:id', (req) => reject(String(req.params.id)));
		app.use(errorMiddleware);
		app.use((_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
			res.status(400).json({ message: 'bad request' });
		});

		const listening = await listenExpress(app);
		servers.push(listening.server);
		expect((await fetch(`${listening.origin}/login/first`)).status).toBe(400);
		expect(client.getStats().recorder.adaptiveActivations).toBe(0);
		received.length = 0;
		expect((await fetch(`${listening.origin}/login/second`)).status).toBe(400);
		await client.flush(5_000);
		expect(client.getStats().recorder.adaptiveActivations).toBe(0);
		const second = enterArgs(received, 'bad:second');
		expect(second.enter?.argsOmitted).toBe(true);
	});

	test('next(route) keeps the final execution key and captures a later handoff', async () => {
		const { ingestFetch, received } = recordingFetch();
		const created = RasputinInit(
			{
				dsn: 'http://rdn_route_handoff@localhost/proj_route_handoff',
				projectApiKey: 'rp_route_handoff',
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
		const loadSkip = created.client.execution.trace('src/skip.ts:loadSkip', (id: string) => {
			throw new Error(`skip:${id}`);
		});
		const app = express();
		app.use(created.requestMiddleware);
		app.get('/skip/fixed', (_req, _res, next) => {
			next('route');
		});
		app.get('/skip/:id', (req) => loadSkip(String(req.params.id)));
		app.use(created.errorMiddleware);
		app.use((_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
			res.status(500).json({ message: 'handled-by-app' });
		});

		const listening = await listenExpress(app);
		servers.push(listening.server);
		expect((await fetch(`${listening.origin}/skip/other`)).status).toBe(500);
		await created.client.flush(5_000);
		expect(created.client.getStats().recorder.adaptiveActivations).toBe(1);

		received.length = 0;
		expect((await fetch(`${listening.origin}/skip/fixed`)).status).toBe(500);
		await created.client.flush(5_000);

		const handedOff = enterArgs(received, 'skip:fixed', 'loadSkip');
		expect(handedOff.enter?.args).toEqual(['fixed']);
		expect(handedOff.event?.request?.route).toBe('/skip/:id');

		const key = 'http:GET:/skip/:id';
		const functionKeys = executionKeysOf(received, '/ingest/functionMetrics');
		const executionKeys = executionKeysOf(received, '/ingest/executionMetrics');
		expect(functionKeys).toEqual([key]);
		expect(executionKeys).toEqual([key]);
		expect([...functionKeys, ...executionKeys].join('\0')).not.toContain('/skip/fixed');
	});

	test('next(route) does not capture args when only the skipped route is active', async () => {
		const { ingestFetch, received } = recordingFetch();
		const created = RasputinInit(
			{
				dsn: 'http://rdn_route_handoff_down@localhost/proj_route_handoff_down',
				projectApiKey: 'rp_route_handoff_down',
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
		const loadSkip = created.client.execution.trace('src/skip.ts:loadSkipDown', (id: string) => {
			throw new Error(`skip:${id}`);
		});
		const app = express();
		app.use(created.requestMiddleware);
		app.get('/skip/fixed', (req, _res, next) => {
			if (req.headers['x-handoff'] === '1') {
				next('route');
				return;
			}
			loadSkip('direct');
		});
		app.get('/skip/:id', (req) => loadSkip(String(req.params.id)));
		app.use(created.errorMiddleware);
		app.use((_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
			res.status(500).json({ message: 'handled-by-app' });
		});

		const listening = await listenExpress(app);
		servers.push(listening.server);
		expect((await fetch(`${listening.origin}/skip/fixed`)).status).toBe(500);
		await created.client.flush(5_000);
		expect(created.client.getStats().recorder.adaptiveActivations).toBe(1);
		expect(enterArgs(received, 'skip:direct', 'loadSkipDown').enter?.argsOmitted).toBe(true);

		received.length = 0;
		expect(
			(
				await fetch(`${listening.origin}/skip/fixed`, {
					headers: { 'x-handoff': '1' },
				})
			).status,
		).toBe(500);
		await created.client.flush(5_000);

		const handedOff = enterArgs(received, 'skip:fixed', 'loadSkipDown');
		expect(handedOff.enter?.argsOmitted).toBe(true);
		expect(handedOff.enter?.args).toBeUndefined();
		expect(handedOff.event?.request?.route).toBe('/skip/:id');
		expect(executionKeysOf(received, '/ingest/executionMetrics')).toEqual(['http:GET:/skip/:id']);
	});
});
