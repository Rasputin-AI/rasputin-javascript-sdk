import { afterEach, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { node } from '../src/runtime/node';
import type { ServerRuntime } from '../src/shared/server-runtime';

const LOCAL_API = 'http://127.0.0.1:1';

type TestFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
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

const recordingFetch = (): { fetch: TestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const fetch: TestFetch = async (input, init) => {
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
		return Response.json({ ok: true });
	};
	return { fetch, received };
};

const validOptions = {
	dsn: 'http://rdn_test@localhost/proj_test',
	projectApiKey: 'rp_test',
	environment: 'local',
	release: 'abcdef0',
	apiUrl: LOCAL_API,
	moduleUrl: import.meta.url,
	logSuccess: false,
} as const;

const RASPUTIN_PROCESS_LISTENER = Symbol.for('rasputin.process.listener.v1');

const rasputinProcessListenerCount = () =>
	process.listeners('uncaughtException').filter((listener) => RASPUTIN_PROCESS_LISTENER in listener)
		.length;

describe('node server runtime', () => {
	const runtimes: ServerRuntime[] = [];

	afterEach(async () => {
		while (runtimes.length) {
			await runtimes.pop()?.close();
		}
	});

	const start = (capture = true, fetch?: TestFetch) => {
		const runtime = node(validOptions, {
			fetch,
			announceDeploy: false,
			installTransportSignalHandlers: false,
			installGlobalHandlers: false,
		});
		runtime.start({ capture });
		runtimes.push(runtime);
		return runtime;
	};

	test('createRequestScope isolates concurrent async work', async () => {
		const runtime = start(true);
		const seen: string[] = [];
		const left = runtime.createRequestScope({ method: 'GET', route: '/left' });
		const right = runtime.createRequestScope({ method: 'POST', route: '/right' });

		const leftRun = left.run(async () => {
			seen.push('left-enter');
			await Promise.resolve();
			seen.push('left-exit');
			return 'L';
		});
		const rightRun = right.run(async () => {
			seen.push('right-enter');
			await Promise.resolve();
			seen.push('right-exit');
			return 'R';
		});

		expect(await leftRun).toBe('L');
		expect(await rightRun).toBe('R');
		expect(seen).toContain('left-enter');
		expect(seen).toContain('right-enter');
		left.finish({ status: 200 });
		right.finish({ status: 200 });
	});

	test('preserves thrown identity inside a request scope', () => {
		const runtime = start(true);
		const boom = new TypeError('scoped boom');
		const scope = runtime.createRequestScope({ method: 'GET', route: '/boom' });
		try {
			scope.run(() => {
				throw boom;
			});
			throw new Error('expected throw');
		} catch (error) {
			expect(error).toBe(boom);
		} finally {
			scope.observeError(boom);
			scope.finish({ status: 500 });
		}
	});

	test('captureException sends ingest after start({ capture: true })', async () => {
		const { fetch, received } = recordingFetch();
		const runtime = start(true, fetch);
		const error = new TypeError('reported');
		const scope = runtime.createRequestScope({ method: 'GET', route: '/orders' });
		const observation = scope.run(() => scope.observeError(error));
		scope.finish({ status: 500 });
		runtime.captureException(error, {
			observation,
			request: { method: 'GET', route: '/orders', status: 500 },
		});
		await runtime.flush(5_000);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		expect(ingest).toBeDefined();
		const body = ingest?.body as { events: Array<{ type: string; message: string }> };
		expect(body.events[0]).toMatchObject({ type: 'TypeError', message: 'reported' });
	});

	test('start({ capture: false }) sends no ingest and does not announce', async () => {
		const { fetch, received } = recordingFetch();
		const runtime = start(false, fetch);
		runtime.captureException(new Error('during prerender'));
		await runtime.flush(1_000);
		expect(received).toEqual([]);
	});

	test('a live start after an inert start begins reporting', async () => {
		const { fetch, received } = recordingFetch();
		const runtime = node(validOptions, {
			fetch,
			announceDeploy: false,
			installTransportSignalHandlers: false,
			installGlobalHandlers: false,
		});
		runtimes.push(runtime);
		runtime.start({ capture: false });
		runtime.captureException(new Error('during prerender'));
		await runtime.flush(1_000);
		expect(received).toEqual([]);
		runtime.start({ capture: true });
		runtime.captureException(new Error('after boot'));
		await runtime.flush(5_000);
		const ingest = received.find((item) => item.url.endsWith('/ingest'));
		expect(ingest).toBeDefined();
		const body = ingest?.body as { events: Array<{ message: string }> };
		expect(body.events[0]?.message).toBe('after boot');
	});

	test('methods stay inert before start and never throw', async () => {
		const runtime = node(validOptions, {
			announceDeploy: false,
			installTransportSignalHandlers: false,
			installGlobalHandlers: false,
		});
		runtimes.push(runtime);
		const scope = runtime.createRequestScope({ method: 'GET' });
		expect(scope.run(() => 9)).toBe(9);
		scope.observeError(new Error('unused'));
		scope.finish({ status: 200 });
		runtime.captureException(new Error('unused'));
		await runtime.flush();
		await runtime.close();
	});

	test('Rasputin failures stay inert', () => {
		const runtime = node(
			{
				dsn: 'not-a-dsn',
				projectApiKey: '',
				environment: 'local',
				release: '',
			},
			{
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		runtimes.push(runtime);
		expect(() => runtime.start({ capture: true })).not.toThrow();
		const scope = runtime.createRequestScope({ method: 'GET' });
		expect(scope.run(() => 'ok')).toBe('ok');
		expect(() => runtime.captureException(new Error('x'))).not.toThrow();
	});

	test('node() leaves process-global handlers off by default', () => {
		const before = rasputinProcessListenerCount();
		const runtime = node(validOptions, {
			announceDeploy: false,
			installTransportSignalHandlers: false,
		});
		runtime.start({ capture: true });
		runtimes.push(runtime);
		expect(rasputinProcessListenerCount()).toBe(before);
	});

	test('node({ installGlobalHandlers: false }) leaves process-global handlers off', () => {
		const before = rasputinProcessListenerCount();
		const runtime = node(
			{ ...validOptions, installGlobalHandlers: false },
			{
				announceDeploy: false,
				installTransportSignalHandlers: false,
			},
		);
		runtime.start({ capture: true });
		runtimes.push(runtime);
		expect(rasputinProcessListenerCount()).toBe(before);
	});

	test('node({ installGlobalHandlers: true }) installs process-global handlers', async () => {
		const before = rasputinProcessListenerCount();
		const runtime = node(
			{ ...validOptions, installGlobalHandlers: true },
			{
				announceDeploy: false,
				installTransportSignalHandlers: false,
			},
		);
		runtime.start({ capture: true });
		runtimes.push(runtime);
		expect(rasputinProcessListenerCount()).toBeGreaterThan(before);
		await runtime.close();
		expect(rasputinProcessListenerCount()).toBe(before);
	});

	test('omitted recorder options report adaptive mode', async () => {
		const { fetch, received } = recordingFetch();
		const runtime = start(true, fetch);
		await runtime.flush(5_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: { sdk_name: '@rasputin-ai/sveltekit', reported_mode: 'adaptive' },
		});
	});

	test('alwaysCaptureValues true reports full mode', async () => {
		const { fetch, received } = recordingFetch();
		const runtime = node(
			{
				...validOptions,
				executionRecorder: {
					alwaysCaptureValues: true,
					dynamicFullCaptureDurationMs: 60_000,
				},
			},
			{
				fetch,
				announceDeploy: false,
				installTransportSignalHandlers: false,
				installGlobalHandlers: false,
			},
		);
		runtime.start({ capture: true });
		runtimes.push(runtime);
		await runtime.flush(5_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				reported_mode: 'full',
				reported_settings: { fullCaptureDurationMs: 60_000 },
			},
		});
	});
});
