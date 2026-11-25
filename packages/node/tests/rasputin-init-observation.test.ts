import { afterEach, describe, expect, test } from 'bun:test';
import { createClient, runtimeStateUnavailable } from '@rasputin-ai/core';
import { createExecutionRecorder } from '../src/execution-recorder/execution-recorder';
import { installGlobalHandlers } from '../src/install-global-handlers';
import { RasputinInit, type RasputinNodeClient } from '../src/rasputin-init';

const LOCAL_API = 'http://localhost:3000';

type TestFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Captured = { url: string; body: unknown };

const recordingFetch = (): { fetch: TestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const fetchImpl: TestFetch = async (input, init) => {
		received.push({
			url: String(input),
			body: init?.body ? JSON.parse(String(init.body)) : null,
		});
		return Response.json({ ok: true });
	};
	return { fetch: fetchImpl, received };
};

const ingestEvents = (received: Captured[]) => {
	const ingest = received.find((item) => item.url.endsWith('/ingest'));
	return (ingest?.body as { events?: Array<Record<string, unknown>> } | null)?.events ?? [];
};

describe('Node observation capture', () => {
	const closers: Array<{ close: () => Promise<void> }> = [];

	afterEach(async () => {
		while (closers.length) {
			await closers.pop()?.close();
		}
	});

	const wired = (fetch: TestFetch) => {
		const runtime = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const client = createClient(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: 'rp_test',
				environment: 'local',
				release: 'abcdef0',
				apiUrl: LOCAL_API,
				moduleUrl: import.meta.url,
			},
			{
				fetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
				resolveObservation: (observation) => runtime.getErrorState(observation),
			},
		);
		closers.push(client);
		return { client, runtime };
	};

	test('bare captureException does not attach the current ALS execution', async () => {
		const { fetch, received } = recordingFetch();
		const { client, runtime } = wired(fetch);
		const scope = runtime.createScope({ kind: 'http', name: 'active' });
		scope.run(() => {
			client.captureException(new Error('bare-while-active'));
		});
		scope.finish();
		await client.flush(5_000);
		expect(ingestEvents(received)[0]?.runtime_state).toBeUndefined();
	});

	test('capturing A while B is active keeps A evidence only', async () => {
		const { fetch, received } = recordingFetch();
		const { client, runtime } = wired(fetch);
		const scopeA = runtime.createScope({ kind: 'http', name: 'A' });
		const errorA = new Error('from-A');
		const observationA = scopeA.observeError(errorA);
		scopeA.finish();
		const scopeB = runtime.createScope({ kind: 'http', name: 'B' });
		scopeB.run(() => {
			client.captureException(errorA, { observation: observationA });
		});
		scopeB.finish();
		await client.flush(5_000);
		const state = ingestEvents(received)[0]?.runtime_state as
			| { execution?: { name?: string } }
			| undefined;
		expect(state?.execution?.name).toBe('A');
	});

	test('explicit unavailable stays terminal even with an observation present', async () => {
		const { fetch, received } = recordingFetch();
		const { client, runtime } = wired(fetch);
		const scope = runtime.createScope({ kind: 'job', name: 'hidden' });
		const observation = scope.observeError(new Error('hidden'));
		scope.finish();
		client.captureException(new Error('hidden'), {
			observation,
			runtimeState: runtimeStateUnavailable,
		});
		await client.flush(5_000);
		expect(ingestEvents(received)[0]?.runtime_state).toBeUndefined();
	});

	test('reused Error observations stay independent at ingest', async () => {
		const { fetch, received } = recordingFetch();
		const { client, runtime } = wired(fetch);
		const error = new Error('reused');
		const scopeA = runtime.createScope({ kind: 'http', name: 'A' });
		const observationA = scopeA.observeError(error);
		scopeA.finish();
		const scopeB = runtime.createScope({ kind: 'http', name: 'B' });
		const observationB = scopeB.observeError(error);
		scopeB.finish();
		client.captureException(error, { observation: observationB });
		client.captureException(error, { observation: observationA });
		client.captureException(error);
		await client.flush(5_000);
		const events = ingestEvents(received);
		const names = events.map(
			(event) =>
				(event.runtime_state as { execution?: { name?: string } } | undefined)?.execution?.name,
		);
		expect(names).toEqual(['B', 'A', undefined]);
	});

	test('capture metadata overlays event labels without relabelling the recording', async () => {
		const { fetch, received } = recordingFetch();
		const { client, runtime } = wired(fetch);
		const scope = runtime.createScope({
			kind: 'http',
			name: 'checkout',
			request: { method: 'GET', route: '/original' },
		});
		const observation = scope.observeError(new Error('labelled'));
		scope.finish();
		client.captureException(new Error('labelled'), {
			observation,
			request: { method: 'POST', route: '/overlay-a', status: 500 },
		});
		client.captureException(new Error('labelled'), {
			observation,
			request: { method: 'GET', route: '/overlay-b', status: 404 },
		});
		await client.flush(5_000);
		const events = ingestEvents(received);
		expect(events).toHaveLength(2);
		expect((events[0]?.request as { route?: string } | undefined)?.route).toBe('/overlay-a');
		expect((events[1]?.request as { route?: string } | undefined)?.route).toBe('/overlay-b');
		const firstState = events[0]?.runtime_state as
			| { execution?: { name?: string; request?: { route?: string } } }
			| undefined;
		const secondState = events[1]?.runtime_state as
			| { execution?: { name?: string; request?: { route?: string } } }
			| undefined;
		expect(firstState?.execution?.name).toBe('checkout');
		expect(secondState?.execution?.name).toBe('checkout');
		expect(runtime.getErrorState(observation)?.execution.request?.route).toBe('/original');
		expect(runtime.getErrorState(observation)?.execution.name).toBe('checkout');
	});

	test('public Node observeError is what capture uses', async () => {
		const clients: RasputinNodeClient[] = [];
		const client = RasputinInit({
			dsn: 'http://rdn_test@localhost/proj_test',
			projectApiKey: 'rp_test',
			environment: 'local',
			release: 'abcdef0',
			apiUrl: 'http://127.0.0.1:1',
			moduleUrl: import.meta.url,
			logSuccess: false,
			installGlobalHandlers: false,
			installTransportSignalHandlers: false,
		});
		clients.push(client);
		try {
			const scope = client.execution.createScope({ kind: 'job', name: 'public' });
			const observation = scope.observeError(new Error('public'));
			expect(observation).toBeDefined();
			expect(Object.keys(observation)).toEqual([]);
			scope.finish();
		} finally {
			await client.close();
		}
	});

	test('process uncaughtException does not attach an unrelated ALS request', async () => {
		const captured: Array<{ error: unknown; context?: { observation?: unknown } }> = [];
		const uninstall = installGlobalHandlers(
			{
				captureException: (error, context) => {
					captured.push({ error, context });
				},
				flush: async () => {},
			},
			{ exitOnUncaughtException: false },
		);
		const { fetch } = recordingFetch();
		const { runtime } = wired(fetch);
		const scope = runtime.createScope({ kind: 'http', name: 'unrelated' });
		try {
			scope.run(() => {
				process.emit('uncaughtException', new Error('process-crash'));
			});
			await Bun.sleep(30);
			expect(captured).toHaveLength(1);
			expect((captured[0]?.error as Error).message).toBe('process-crash');
			expect(captured[0]?.context?.observation).toBeUndefined();
		} finally {
			scope.finish();
			uninstall();
		}
	});
});
