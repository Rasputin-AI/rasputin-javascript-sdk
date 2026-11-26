import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import type { TransportFetch } from '@rasputin-ai/core';
import express from 'express';
import { RasputinInit } from '../src/rasputin-init';
import { closeServer, listenExpress } from './listen-express';

const LOCAL_API = 'http://localhost:3000';

describe('Express early disconnect', () => {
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
		const app = express();
		app.use(created.requestMiddleware);
		app.get('/hang', async (_req, res) => {
			started.resolve();
			await new Promise((resolve) => setTimeout(resolve, 8_000));
			res.end('late');
		});
		app.use(created.errorMiddleware);

		const listening = await listenExpress(app);
		servers.push(listening.server);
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
		const app = express();
		app.use(created.requestMiddleware);
		app.get('/hang', async (_req, res) => {
			started.resolve();
			await new Promise<never>((_resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('late hang')), 8_000);
				res.once('close', () => {
					clearTimeout(timer);
					reject(new Error('client closed'));
				});
			});
		});
		app.use(created.errorMiddleware);

		const listening = await listenExpress(app);
		servers.push(listening.server);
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
});
