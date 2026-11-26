import { afterEach, describe, expect, test } from 'bun:test';
import type { TransportFetch } from '@rasputin-ai/core';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { RasputinInit } from '../src/rasputin-init';
import { closeFastify, listenFastify } from './listen-fastify';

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
				message?: string;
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

describe('Fastify execution input', () => {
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

	test('captures a JSON body parsed by Fastify', async () => {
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
		const app = Fastify({ logger: false });
		apps.push(app);
		await app.register(created.plugin);
		app.post<{ Body: { sku?: string } }>('/checkout', async (request) => {
			if (!request.body || typeof request.body !== 'object' || !('sku' in request.body)) {
				throw new Error('unavailable:missing');
			}
			throw new Error('checkout failed');
		});
		app.setErrorHandler((_error: Error, _request, reply: FastifyReply) => {
			reply.status(500).send({ message: 'handled-by-app' });
		});

		const listening = await listenFastify(app);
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

	test('finishes recording when reading the parsed body throws', async () => {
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
		const app = Fastify({ logger: false });
		apps.push(app);
		await app.register(created.plugin);
		app.addHook('preHandler', async (request) => {
			Object.defineProperty(request, 'body', {
				configurable: true,
				enumerable: true,
				get() {
					throw new Error('body exploded');
				},
			});
		});
		app.post('/checkout', async () => {
			throw new Error('checkout failed');
		});
		app.setErrorHandler((_error: Error, _request, reply: FastifyReply) => {
			reply.status(500).send({ message: 'handled-by-app' });
		});

		const listening = await listenFastify(app);
		const response = await fetch(`${listening.origin}/checkout`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ sku: 'sku_1' }),
		});
		await created.client.flush(5_000);

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ message: 'handled-by-app' });
		expect(created.client.getStats().recorder.activeExecutions).toBe(0);
		const event = ingestRuntime(received);
		expect(event?.request ?? event?.runtime_state?.execution?.request).toMatchObject({
			method: 'POST',
			route: '/checkout',
			status: 500,
		});
		expect(event?.message).toBe('checkout failed');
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
		const app = Fastify({ logger: false });
		apps.push(app);
		await app.register(created.plugin);
		app.post<{ Body: { sku?: string } }>('/checkout', async (request) => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			if (!request.body || typeof request.body !== 'object' || !('sku' in request.body)) {
				throw new Error('unavailable:missing');
			}
			throw new Error(`unavailable:${priceSku(String(request.body.sku)).sku}`);
		});
		app.setErrorHandler((_error: Error, _request, reply: FastifyReply) => {
			reply.status(503).send({ message: 'unavailable' });
		});

		const listening = await listenFastify(app);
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
