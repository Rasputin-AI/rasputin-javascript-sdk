import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import type { TransportFetch } from '@rasputin-ai/core';
import express, { type NextFunction, type Request, type Response } from 'express';
import { RasputinInit } from '../src/rasputin-init';
import { closeServer, listenExpress } from './listen-express';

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

const appErrorHandler = (_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
	res.status(500).json({ message: 'handled-by-app' });
};

describe('Express overlapping requests', () => {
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

	test('keeps concurrent automatic HTTP executions isolated', async () => {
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
		const fail = client.execution.trace('src/concurrent.ts:fail', async (id: string) => {
			await new Promise((resolve) => setTimeout(resolve, id === 'slow' ? 40 : 1));
			throw new Error(`failed-${id}`);
		});
		const app = express();
		app.use(requestMiddleware);
		app.get('/fail/:id', async (req) => fail(String(req.params.id)));
		app.use(errorMiddleware);
		app.use(appErrorHandler);

		const listening = await listenExpress(app);
		servers.push(listening.server);
		await Promise.all([
			fetch(`${listening.origin}/fail/slow`),
			fetch(`${listening.origin}/fail/fast`),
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
});
