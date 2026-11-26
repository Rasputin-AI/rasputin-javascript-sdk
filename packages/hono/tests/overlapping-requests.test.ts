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

describe('Hono overlapping requests', () => {
	const inits: ReturnType<typeof RasputinInit>[] = [];

	afterEach(async () => {
		while (inits.length) {
			await inits.pop()?.client.close();
		}
	});

	test('keeps concurrent automatic HTTP executions isolated', async () => {
		const { ingestFetch, received } = recordingFetch();
		const { client, middleware } = RasputinInit(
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
		inits.push({ client, middleware });
		const fail = client.execution.trace('src/concurrent.ts:fail', async (id: string) => {
			await new Promise((resolve) => setTimeout(resolve, id === 'slow' ? 40 : 1));
			throw new Error(`failed-${id}`);
		});
		const app = new Hono();
		app.use(middleware);
		app.get('/fail/:id', (c) => fail(c.req.param('id')));

		await Promise.all([app.request('/fail/slow'), app.request('/fail/fast')]);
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
