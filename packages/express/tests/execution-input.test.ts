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

const ingestRuntime = (received: Captured[]) => {
	const ingest = received.find((item) => item.url.endsWith('/ingest'));
	const event = (
		ingest?.body as {
			events?: Array<{
				request?: { method?: string; route?: string; status?: number };
				runtime_state?: {
					input?: unknown;
					execution?: { request?: { method?: string; route?: string; status?: number } };
					functions?: Array<{ name?: string }>;
				};
			}>;
		} | null
	)?.events?.[0];
	return event;
};

const appErrorHandler = (_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
	res.status(500).json({ message: 'handled-by-app' });
};

describe('Express execution input', () => {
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

	test('captures a JSON body parsed by Express', async () => {
		const { ingestFetch, received } = recordingFetch();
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
				fetch: ingestFetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push(created);
		const app = express();
		app.use(created.requestMiddleware);
		app.use(express.json());
		app.post('/checkout', (req, res) => {
			if (!req.body || typeof req.body !== 'object' || !('sku' in req.body)) {
				res.status(400).end();
				return;
			}
			throw new Error('checkout failed');
		});
		app.use(created.errorMiddleware);
		app.use(appErrorHandler);

		const listening = await listenExpress(app);
		servers.push(listening.server);
		const response = await fetch(`${listening.origin}/checkout`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ sku: 'sku_1' }),
		});
		await created.client.flush(5_000);

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ message: 'handled-by-app' });
		const event = ingestRuntime(received);
		expect(event?.runtime_state?.input).toEqual({ sku: 'sku_1' });
		expect(event?.request ?? event?.runtime_state?.execution?.request).toMatchObject({
			method: 'POST',
			route: '/checkout',
			status: 500,
		});
	});

	test('keeps recording an async JSON POST until the response finishes', async () => {
		const { ingestFetch, received } = recordingFetch();
		const created = RasputinInit(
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
		inits.push(created);
		const priceSku = created.client.execution.trace('src/checkout.ts:priceSku', (sku: string) => ({
			sku,
			cents: 500,
		}));
		const app = express();
		app.use(created.requestMiddleware);
		app.use(express.json());
		app.post('/checkout', async (req) => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			if (!req.body || typeof req.body !== 'object' || !('sku' in req.body)) {
				throw new Error('unavailable:missing');
			}
			throw new Error(`unavailable:${priceSku(String(req.body.sku)).sku}`);
		});
		app.use(created.errorMiddleware);
		app.use((_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
			res.status(503).json({ message: 'unavailable' });
		});

		const listening = await listenExpress(app);
		servers.push(listening.server);
		const response = await fetch(`${listening.origin}/checkout`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ sku: 'sku_1' }),
		});
		await created.client.flush(5_000);

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ message: 'unavailable' });
		const event = ingestRuntime(received);
		expect(event?.runtime_state?.input).toEqual({ sku: 'sku_1' });
		expect(event?.request ?? event?.runtime_state?.execution?.request).toMatchObject({
			method: 'POST',
			route: '/checkout',
			status: 503,
		});
		expect(
			event?.runtime_state?.functions?.some((definition) => definition.name === 'priceSku'),
		).toBe(true);
	});
});
