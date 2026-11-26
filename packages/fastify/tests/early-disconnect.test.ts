import { afterEach, describe, expect, test } from 'bun:test';
import type { TransportFetch } from '@rasputin-ai/core';
import Fastify, { type FastifyInstance } from 'fastify';
import { RasputinInit } from '../src/rasputin-init';
import { closeFastify, listenFastify } from './listen-fastify';

const LOCAL_API = 'http://localhost:3000';

describe('Fastify early disconnect', () => {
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

	test('finishes the recording once when the client disconnects', async () => {
		const started = Promise.withResolvers<void>();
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
				fetch: async () => Response.json({ ok: true }),
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push(created);
		const app = Fastify({ logger: false });
		apps.push(app);
		await app.register(created.plugin);
		app.get('/hang', async () => {
			started.resolve();
			await new Promise((resolve) => setTimeout(resolve, 8_000));
			return 'late';
		});

		const listening = await listenFastify(app);
		const abort = new AbortController();
		const pending = fetch(`${listening.origin}/hang`, { signal: abort.signal });
		await started.promise;
		expect(created.client.getStats().recorder.activeExecutions).toBe(1);
		abort.abort();
		await pending.catch(() => {});
		await Bun.sleep(80);
		expect(created.client.getStats().recorder.activeExecutions).toBe(0);
	});

	test('omits HTTP status when the client disconnects before headers are sent', async () => {
		const started = Promise.withResolvers<void>();
		const received: Array<{ url: string; body: unknown }> = [];
		const ingestFetch: TransportFetch = async (input, init) => {
			received.push({
				url: String(input),
				body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
			});
			return Response.json({ ok: true });
		};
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
		app.get('/hang', async (request) => {
			started.resolve();
			await new Promise<never>((_resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('late hang')), 8_000);
				request.raw.once('close', () => {
					clearTimeout(timer);
					reject(new Error('client closed'));
				});
			});
		});

		const listening = await listenFastify(app);
		const abort = new AbortController();
		const pending = fetch(`${listening.origin}/hang`, { signal: abort.signal });
		await started.promise;
		abort.abort();
		await pending.catch(() => {});
		await Bun.sleep(80);
		await created.client.flush(5_000);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		const event = (
			ingest?.body as { events?: Array<{ message?: string; request?: { status?: number } }> } | null
		)?.events?.[0];
		expect(event?.message).toBe('client closed');
		expect(event?.request?.status).toBeUndefined();
	});

	test('closes once when the client disconnects after the body has been read', async () => {
		const started = Promise.withResolvers<void>();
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
				fetch: async () => Response.json({ ok: true }),
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push(created);
		const app = Fastify({ logger: false });
		apps.push(app);
		await app.register(created.plugin);
		app.post<{ Body: { sku?: string } }>('/hang', async (request) => {
			if (!request.body || typeof request.body !== 'object' || !('sku' in request.body)) {
				throw new Error('missing body');
			}
			started.resolve();
			await new Promise((resolve) => setTimeout(resolve, 8_000));
			return { late: true };
		});

		const listening = await listenFastify(app);
		const abort = new AbortController();
		const pending = fetch(`${listening.origin}/hang`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ sku: 'sku_1' }),
			signal: abort.signal,
		});
		await started.promise;
		expect(created.client.getStats().recorder.activeExecutions).toBe(1);
		abort.abort();
		await pending.catch(() => {});
		await Bun.sleep(80);
		expect(created.client.getStats().recorder.activeExecutions).toBe(0);
	});
});
