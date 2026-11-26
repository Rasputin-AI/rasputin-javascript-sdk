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

describe('Fastify overlapping requests', () => {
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

	test('keeps concurrent automatic HTTP executions isolated', async () => {
		const { ingestFetch, received } = recordingFetch();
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
				fetch: ingestFetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		inits.push({ client, plugin });
		const fail = client.execution.trace('src/concurrent.ts:fail', async (id: string) => {
			await new Promise((resolve) => setTimeout(resolve, id === 'slow' ? 40 : 1));
			throw new Error(`failed-${id}`);
		});
		const app = Fastify({ logger: false });
		apps.push(app);
		await app.register(plugin);
		app.get<{ Params: { id: string } }>('/fail/:id', async (request) => fail(request.params.id));
		app.setErrorHandler((_error: Error, _request, reply: FastifyReply) => {
			reply.status(500).send({ message: 'handled-by-app' });
		});

		const listening = await listenFastify(app);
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
