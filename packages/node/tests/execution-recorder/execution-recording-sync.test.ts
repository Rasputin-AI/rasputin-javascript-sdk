import { afterEach, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import type { SessionRecordingPayload } from '../../src/execution-recorder/execution-recorder-hooks';
import type { ExecutionRecorderOptions } from '../../src/execution-recorder/execution-recorder-types';
import { createExecutionRecordingCoordinator } from '../../src/execution-recorder/execution-recording-sync';

type Captured = { url: string; body: unknown };

const coordinators: Array<ReturnType<typeof createExecutionRecordingCoordinator>> = [];

afterEach(async () => {
	while (coordinators.length) {
		await coordinators.pop()?.close();
	}
});

const parseBody = (init?: RequestInit) => {
	if (!init?.body) return null;
	if (typeof init.body === 'string') return JSON.parse(init.body);
	return { binary: true };
};

const recordingPayload = (executionId = 'e1'): SessionRecordingPayload => ({
	sessionId: 's1',
	executionId,
	outcome: 'success',
	runtimeState: {
		version: 4,
		captureProfile: {
			source: 'automatic',
			functionBoundaries: 'full',
			functionValues: 'full',
			timings: 'full',
		},
		executionId,
		execution: { kind: 'job', name: 'sync' },
		functions: [],
		events: [],
	},
});

const activeSession = (input?: { id?: string; requestedCount?: number }) => ({
	id: input?.id ?? 's1',
	execution_key: 'job:sync',
	expires_at: new Date(Date.now() + 60_000).toISOString(),
	requested_count: input?.requestedCount ?? 3,
	overrides: null,
	status: 'active',
});

const hangUntilAborted = (signal: AbortSignal | null | undefined, onAbort: () => void) =>
	new Promise<Response>((_resolve, reject) => {
		const abort = () => {
			onAbort();
			reject(new DOMException('aborted', 'AbortError'));
		};
		if (!signal) return;
		if (signal.aborted) {
			abort();
			return;
		}
		signal.addEventListener('abort', abort, { once: true });
	});

const createCoordinator = (
	fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
	recorderOptions?: ExecutionRecorderOptions,
	nowMs?: () => number,
) => {
	const coordinator = createExecutionRecordingCoordinator({
		environment: 'local',
		ingestToken: 'token',
		activateUrl: 'http://localhost:3000/ingest/executionRecording/activate',
		syncUrl: 'http://localhost:3000/ingest/executionRecording/sync',
		recordingsUrl: 'http://localhost:3000/ingest/executionRecording/recordings',
		sdkName: '@rasputin-ai/node',
		sdkVersion: '0.0.0',
		release: 'abcdef0',
		recorderOptions,
		fetch: fetchImpl,
		pollIntervalMs: 60_000,
		pollJitterMs: 0,
		nowMs,
	});
	coordinators.push(coordinator);
	return coordinator;
};

describe('execution recording sync', () => {
	test('a failed sync does not disable session recording uploads', async () => {
		const received: Captured[] = [];
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			received.push({ url, body: parseBody(init) });
			if (url.endsWith('/sync')) return new Response('not found', { status: 404 });
			if (url.endsWith('/recordings')) {
				return Response.json({ ok: true, received: 1, rejected: 0 });
			}
			return Response.json({ activations: [], sessions: [] });
		};
		const coordinator = createCoordinator(fetchImpl);
		await coordinator.flush(1_000);
		coordinator.enqueueRecording(recordingPayload());
		await coordinator.flush(1_000);
		expect(received.some((item) => item.url.endsWith('/recordings'))).toBe(true);
	});

	test('recordings include the process release SHA', async () => {
		const bodies: unknown[] = [];
		const coordinator = createExecutionRecordingCoordinator({
			environment: 'local',
			ingestToken: 'token',
			activateUrl: 'http://localhost:3000/ingest/executionRecording/activate',
			syncUrl: 'http://localhost:3000/ingest/executionRecording/sync',
			recordingsUrl: 'http://localhost:3000/ingest/executionRecording/recordings',
			sdkName: '@rasputin-ai/node',
			sdkVersion: '0.0.0',
			release: 'abcdef0123456789abcdef0123456789abcdef01',
			fetch: async (input, init) => {
				if (String(input).endsWith('/recordings')) {
					bodies.push(init?.body);
					return Response.json({ ok: true, received: 1, rejected: 0 });
				}
				return Response.json({ activations: [], sessions: [] });
			},
			pollIntervalMs: 60_000,
			pollJitterMs: 0,
		});
		coordinators.push(coordinator);
		coordinator.enqueueRecording(recordingPayload());
		await coordinator.flush(1_000);
		expect(bodies).toHaveLength(1);
		const raw = bodies[0];
		const encoded = raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(String(raw ?? ''));
		const json =
			encoded[0] === 0x1f && encoded[1] === 0x8b
				? gunzipSync(encoded).toString('utf8')
				: encoded.toString('utf8');
		expect(JSON.parse(json)).toMatchObject({
			instance_id: expect.stringMatching(
				/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
			),
			recordings: [{ release: 'abcdef0123456789abcdef0123456789abcdef01' }],
		});
	});

	test('every instance can admit up to the session requested count', async () => {
		const fetchImpl = async () =>
			Response.json({
				activations: [],
				sessions: [activeSession({ requestedCount: 2 })],
			});
		const a = createCoordinator(fetchImpl);
		const b = createCoordinator(fetchImpl);
		await a.flush(1_000);
		await b.flush(1_000);
		expect(a.peekSessions().get('job:sync')).toBeDefined();
		expect(b.peekSessions().get('job:sync')).toBeDefined();
		expect(a.consumeSession('job:sync')?.sessionId).toBe('s1');
		expect(a.consumeSession('job:sync')?.sessionId).toBe('s1');
		expect(a.consumeSession('job:sync')).toBeUndefined();
		expect(a.peekSessions().size).toBe(0);
		expect(b.consumeSession('job:sync')?.sessionId).toBe('s1');
	});

	test('consume still admits a session that expired after the request started', async () => {
		let now = 1_000;
		const coordinator = createCoordinator(
			async () =>
				Response.json({
					activations: [],
					sessions: [
						{
							id: 's1',
							execution_key: 'job:sync',
							expires_at: new Date(1_500).toISOString(),
							requested_count: 1,
							overrides: null,
							status: 'active',
						},
					],
				}),
			undefined,
			() => now,
		);
		await coordinator.flush(1_000);
		expect(coordinator.peekSessions().get('job:sync')).toBeDefined();
		now = 1_600;
		expect(coordinator.peekSessions().size).toBe(0);
		expect(coordinator.consumeSession('job:sync')?.sessionId).toBe('s1');
		expect(coordinator.consumeSession('job:sync')).toBeUndefined();
	});

	test('a refresh that omits an expired session still admits an in-flight request', async () => {
		let now = 1_000;
		let listSession = true;
		const coordinator = createCoordinator(
			async (input) => {
				if (String(input).endsWith('/recordings')) {
					return Response.json({ ok: true, received: 1, rejected: 0 });
				}
				return Response.json({
					activations: [],
					sessions: listSession
						? [
								{
									id: 's1',
									execution_key: 'http:GET:/orders/:id',
									expires_at: new Date(1_500).toISOString(),
									requested_count: 1,
									overrides: null,
									status: 'active',
								},
							]
						: [],
				});
			},
			undefined,
			() => now,
		);
		await coordinator.flush(1_000);
		const uploads: SessionRecordingPayload[] = [];
		const runtime = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => now,
				sessionCaptureSnapshot: coordinator.peekSessions,
				consumeSession: coordinator.consumeSession,
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const scope = runtime.createScope({ kind: 'http', request: { method: 'GET' } });
		now = 1_600;
		listSession = false;
		await coordinator.flush(1_000);
		expect(coordinator.peekSessions().size).toBe(0);
		scope.mergeMetadata({ request: { route: '/orders/:id' } });
		scope.run(() => 'ok');
		scope.finish();
		expect(uploads).toHaveLength(1);

		const late = runtime.createScope({ kind: 'http', request: { method: 'GET' } });
		late.mergeMetadata({ request: { route: '/orders/:id' } });
		late.run(() => 'ok');
		late.finish();
		expect(uploads).toHaveLength(1);
	});

	test('cancel drops unused sessions and still uploads already captured recordings', async () => {
		const received: Captured[] = [];
		let cancelled = false;
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			received.push({ url, body: parseBody(init) });
			if (url.endsWith('/recordings')) return Response.json({ ok: true, received: 1, rejected: 0 });
			return Response.json({
				activations: [],
				sessions: cancelled ? [] : [activeSession({ requestedCount: 2 })],
			});
		};
		const coordinator = createCoordinator(fetchImpl);
		await coordinator.flush(1_000);
		expect(coordinator.consumeSession('job:sync')?.sessionId).toBe('s1');
		cancelled = true;
		await coordinator.flush(1_000);
		expect(coordinator.peekSessions().size).toBe(0);
		coordinator.enqueueRecording(recordingPayload());
		await coordinator.flush(1_000);
		expect(received.some((item) => item.url.endsWith('/recordings'))).toBe(true);
	});

	test('sync reports process recorder options including redact keys', async () => {
		const received: Captured[] = [];
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			received.push({ url: String(input), body: parseBody(init) });
			return Response.json({ activations: [], sessions: [] });
		};
		const coordinator = createCoordinator(fetchImpl, {
			maxDepth: 2,
			redactKeys: ['email'],
			excludeSources: ['src/logger/**'],
		});
		await coordinator.flush(1_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				reported_mode: 'adaptive',
				reported_settings: {
					maxDepth: 2,
					redactKeys: ['email'],
					excludeSources: ['src/logger/**'],
					recorder_enabled: true,
				},
			},
		});
		expect(sync?.body).not.toHaveProperty('types');
	});

	test('omitted capture options report adaptive mode', async () => {
		const received: Captured[] = [];
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			received.push({ url: String(input), body: parseBody(init) });
			return Response.json({ activations: [], sessions: [] });
		};
		await createCoordinator(fetchImpl).flush(1_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({ instance: { reported_mode: 'adaptive' } });
	});

	test('alwaysCaptureValues false reports adaptive duration on the existing wire field', async () => {
		const received: Captured[] = [];
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			received.push({ url: String(input), body: parseBody(init) });
			return Response.json({ activations: [], sessions: [] });
		};
		await createCoordinator(fetchImpl, {
			alwaysCaptureValues: false,
			dynamicFullCaptureDurationMs: 60_000,
		}).flush(1_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				reported_mode: 'adaptive',
				reported_settings: { fullCaptureDurationMs: 60_000 },
			},
		});
	});

	test('alwaysCaptureValues true reports full mode and does not notify activations', async () => {
		const received: Captured[] = [];
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			received.push({ url: String(input), body: parseBody(init) });
			if (String(input).endsWith('/activate')) return Response.json({ ok: true });
			return Response.json({ activations: [], sessions: [] });
		};
		const coordinator = createCoordinator(fetchImpl, {
			alwaysCaptureValues: true,
			dynamicFullCaptureDurationMs: 60_000,
		});
		coordinator.activate(
			{ kind: 'job', name: 'sync' },
			{ activatedAtMs: Date.now(), expiresAtMs: Date.now() + 60_000 },
		);
		await coordinator.flush(1_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				reported_mode: 'full',
				reported_settings: { fullCaptureDurationMs: 60_000 },
			},
		});
		expect(received.some((item) => item.url.endsWith('/activate'))).toBe(false);
	});

	test('session recordings post only to recordings and leave ingest unused', async () => {
		const received: Captured[] = [];
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			received.push({ url, body: parseBody(init) });
			if (url.endsWith('/recordings')) return Response.json({ ok: true, received: 1, rejected: 0 });
			if (url.endsWith('/activate')) return Response.json({ ok: true });
			return Response.json({ activations: [], sessions: [] });
		};
		const coordinator = createCoordinator(fetchImpl);
		coordinator.enqueueRecording({ ...recordingPayload(), outcome: 'error' });
		coordinator.activate(
			{ kind: 'job', name: 'sync' },
			{ activatedAtMs: Date.now(), expiresAtMs: Date.now() + 60_000 },
		);
		await coordinator.flush(1_000);
		expect(received.some((item) => item.url.endsWith('/recordings'))).toBe(true);
		expect(received.some((item) => item.url.endsWith('/activate'))).toBe(true);
		expect(received.some((item) => item.url.endsWith('/ingest'))).toBe(false);
	});

	test('completed_session_ids stops further local admission', async () => {
		let complete = false;
		const coordinator = createCoordinator(async (input) => {
			if (String(input).endsWith('/recordings')) {
				complete = true;
				return Response.json({
					ok: true,
					received: 1,
					rejected: 0,
					completed_session_ids: ['s1'],
				});
			}
			return Response.json({
				activations: [],
				sessions: complete ? [] : [activeSession({ requestedCount: 4 })],
			});
		});
		await coordinator.flush(1_000);
		expect(coordinator.peekSessions().get('job:sync')).toBeDefined();
		coordinator.enqueueRecording(recordingPayload());
		await coordinator.flush(1_000);
		expect(coordinator.peekSessions().size).toBe(0);
		expect(coordinator.consumeSession('job:sync')).toBeUndefined();
	});

	test('consuming a session preserves session overrides', async () => {
		const coordinator = createCoordinator(async () =>
			Response.json({
				activations: [],
				sessions: [
					{
						id: 's1',
						execution_key: 'job:sync',
						expires_at: new Date(Date.now() + 60_000).toISOString(),
						requested_count: 1,
						overrides: {
							maxDepth: 6,
							redactKeys: ['email'],
							excludeSources: ['src/logger.ts'],
							maxCapturedCallsPerFunction: 6,
							maxExecutionHoldMs: 2_000,
						},
						status: 'active',
					},
				],
			}),
		);
		await coordinator.flush(1_000);
		const session = coordinator.consumeSession('job:sync');
		expect(session).toMatchObject({
			redactKeys: ['email'],
			excludeSources: ['src/logger.ts'],
			maxCapturedCallsPerFunction: 6,
			maxExecutionHoldMs: 2_000,
		});
		expect(session?.serializer).toBeDefined();
		expect(session?.serializer?.serialize({ a: { b: { c: { d: 1 } } } })).toEqual({
			a: { b: { c: { d: 1 } } },
		});
	});

	test('close still POSTs /sync with instance presence and without types', async () => {
		const syncBodies: unknown[] = [];
		const coordinator = createCoordinator(async (input, init) => {
			if (String(input).endsWith('/sync')) syncBodies.push(parseBody(init));
			return Response.json({ activations: [], sessions: [] });
		});
		await coordinator.close();
		expect(syncBodies).toHaveLength(1);
		expect(syncBodies[0]).toMatchObject({
			instance: {
				sdk_name: '@rasputin-ai/node',
				release: 'abcdef0',
			},
		});
		expect(syncBodies[0]).not.toHaveProperty('types');
	});

	test('successful sync polls do not retain abort listeners', async () => {
		const listeners = new Map<AbortSignal, number>();
		const add = AbortSignal.prototype.addEventListener;
		const remove = AbortSignal.prototype.removeEventListener;
		const any = AbortSignal.any;
		let compositeSignals = 0;
		AbortSignal.prototype.addEventListener = function (type, listener, options) {
			if (type === 'abort') listeners.set(this, (listeners.get(this) ?? 0) + 1);
			return add.call(this, type, listener, options);
		};
		AbortSignal.prototype.removeEventListener = function (type, listener, options) {
			if (type === 'abort') {
				const next = (listeners.get(this) ?? 1) - 1;
				if (next <= 0) listeners.delete(this);
				else listeners.set(this, next);
			}
			return remove.call(this, type, listener, options);
		};
		AbortSignal.any = (signals) => {
			compositeSignals++;
			return any.call(AbortSignal, signals);
		};
		const retained = () => Math.max(0, ...listeners.values());
		try {
			let syncs = 0;
			const coordinator = createExecutionRecordingCoordinator({
				environment: 'local',
				ingestToken: 'token',
				activateUrl: 'http://localhost:3000/ingest/executionRecording/activate',
				syncUrl: 'http://localhost:3000/ingest/executionRecording/sync',
				recordingsUrl: 'http://localhost:3000/ingest/executionRecording/recordings',
				sdkName: '@rasputin-ai/node',
				sdkVersion: '0.0.0',
				release: 'abcdef0',
				fetch: async () => {
					syncs++;
					return Response.json({ activations: [], sessions: [] });
				},
				pollIntervalMs: 5,
				pollJitterMs: 0,
			});
			coordinators.push(coordinator);
			while (syncs < 1) await Bun.sleep(1);
			const afterFirst = retained();
			while (syncs < 7) await Bun.sleep(1);
			expect(retained() - afterFirst).toBe(0);
			expect(compositeSignals).toBe(0);
		} finally {
			AbortSignal.prototype.addEventListener = add;
			AbortSignal.prototype.removeEventListener = remove;
			AbortSignal.any = any;
		}
	});

	test('flush deadline aborts a stalled response body read', async () => {
		let syncs = 0;
		let bodyReadsAborted = 0;
		const coordinator = createCoordinator(async (input, init) => {
			if (String(input).endsWith('/sync')) {
				syncs++;
				const signal = init?.signal;
				return {
					ok: true,
					status: 200,
					json: async () => {
						await new Promise<never>((_resolve, reject) => {
							const onAbort = () => {
								bodyReadsAborted++;
								reject(new DOMException('aborted', 'AbortError'));
							};
							if (!signal) return;
							if (signal.aborted) {
								onAbort();
								return;
							}
							signal.addEventListener('abort', onAbort, { once: true });
						});
					},
				} as Response;
			}
			return Response.json({ activations: [], sessions: [] });
		});
		const started = Date.now();
		await coordinator.flush(5);
		expect(syncs).toBe(1);
		expect(Date.now() - started).toBeLessThan(100);
		expect(bodyReadsAborted).toBe(1);
	});

	test('flush deadline aborts an already-running recording upload', async () => {
		let recordingsStarted = 0;
		let recordingsAborted = 0;
		const coordinator = createCoordinator(async (input, init) => {
			if (String(input).endsWith('/recordings')) {
				recordingsStarted++;
				return await hangUntilAborted(init?.signal, () => {
					recordingsAborted++;
				});
			}
			return Response.json({ activations: [], sessions: [] });
		});
		coordinator.enqueueRecording(recordingPayload());
		while (recordingsStarted === 0) await Bun.sleep(1);
		const started = Date.now();
		await coordinator.flush(5);
		expect(Date.now() - started).toBeLessThan(100);
		const abortWait = Date.now();
		while (recordingsAborted === 0 && Date.now() - abortWait < 100) await Bun.sleep(1);
		expect(recordingsAborted).toBe(1);
	});

	test('flush deadline does not wait out an in-flight sync', async () => {
		let syncs = 0;
		let syncsAborted = 0;
		const coordinator = createCoordinator(async (input, init) => {
			if (String(input).endsWith('/sync')) {
				syncs++;
				return await hangUntilAborted(init?.signal, () => {
					syncsAborted++;
				});
			}
			return Response.json({ activations: [], sessions: [] });
		});
		const hanging = coordinator.flush(10_000);
		while (syncs === 0) await Bun.sleep(1);
		const started = Date.now();
		await coordinator.flush(5);
		expect(Date.now() - started).toBeLessThan(100);
		const abortWait = Date.now();
		while (syncsAborted === 0 && Date.now() - abortWait < 100) await Bun.sleep(1);
		expect(syncsAborted).toBe(1);
		await hanging;
	});

	test('a timed-out flush does not abort later syncs', async () => {
		const abortedAtStart: boolean[] = [];
		const coordinator = createCoordinator(async (_input, init) => {
			abortedAtStart.push(init?.signal?.aborted === true);
			if (abortedAtStart.length === 1) {
				return await new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						'abort',
						() => reject(new DOMException('aborted', 'AbortError')),
						{ once: true },
					);
				});
			}
			if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
			return Response.json({ activations: [], sessions: [] });
		});
		await coordinator.flush(1);
		while (abortedAtStart.length === 0) await Bun.sleep(1);
		await Bun.sleep(20);
		await coordinator.flush(1_000);
		expect(abortedAtStart).toEqual([false, false]);
	});

	test('recording retries reuse one encoded body', async () => {
		const bodies: unknown[] = [];
		const coordinator = createCoordinator(async (input, init) => {
			if (String(input).endsWith('/recordings')) {
				bodies.push(init?.body);
				if (bodies.length === 1) return new Response('unavailable', { status: 503 });
				return Response.json({ ok: true, received: 1, rejected: 0 });
			}
			return Response.json({ activations: [], sessions: [] });
		});
		coordinator.enqueueRecording(recordingPayload());
		await coordinator.flush(2_000);
		expect(bodies.length).toBeGreaterThanOrEqual(2);
		expect(bodies[0]).toBe(bodies[1]);
	});

	test('late route resolution does not consume a replacement session', async () => {
		let sessionId = 'old-session';
		const coordinator = createCoordinator(async () =>
			Response.json({
				activations: [],
				sessions: [
					{
						id: sessionId,
						execution_key: 'http:GET:/orders/:id',
						expires_at: new Date(Date.now() + 60_000).toISOString(),
						requested_count: 1,
						overrides: null,
						status: 'active',
					},
				],
			}),
		);
		await coordinator.flush(1_000);
		const uploads: SessionRecordingPayload[] = [];
		const runtime = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => Date.now(),
				sessionCaptureSnapshot: coordinator.peekSessions,
				consumeSession: coordinator.consumeSession,
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const scope = runtime.createScope({ kind: 'http', request: { method: 'GET' } });
		sessionId = 'replacement-session';
		await coordinator.flush(1_000);
		scope.mergeMetadata({ request: { route: '/orders/:id' } });
		const work = runtime.trace('src/jobs.ts:work', (value: string) => value);
		scope.run(() => work('do-not-capture-for-new-session'));
		scope.finish();
		expect(uploads).toHaveLength(0);
	});
});
