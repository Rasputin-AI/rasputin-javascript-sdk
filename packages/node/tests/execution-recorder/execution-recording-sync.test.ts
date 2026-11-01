import { afterEach, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import type { SessionRecordingPayload } from '../../src/execution-recorder/execution-recorder-hooks';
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
	mode: 'full' | 'adaptive' = 'adaptive',
	recorderOptions?: { maxDepth?: number; redactKeys?: string[]; excludeSources?: string[] },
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
		mode,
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
		coordinator.observeType('job:sync');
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
			mode: 'adaptive',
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
		const coordinator = createCoordinator(fetchImpl, 'adaptive', {
			maxDepth: 2,
			redactKeys: ['email'],
			excludeSources: ['src/logger/**'],
		});
		coordinator.observeType('job:sync');
		await coordinator.flush(1_000);
		const sync = received.find((item) => item.url.endsWith('/sync'));
		expect(sync?.body).toMatchObject({
			instance: {
				reported_settings: {
					maxDepth: 2,
					redactKeys: ['email'],
					excludeSources: ['src/logger/**'],
					recorder_enabled: true,
					scrubPII: false,
				},
			},
		});
	});

	test('sync reports scrubPII when the client option is on', async () => {
		const received: Captured[] = [];
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			received.push({ url: String(input), body: parseBody(init) });
			return Response.json({ activations: [], sessions: [] });
		};
		const coordinator = createExecutionRecordingCoordinator({
			environment: 'local',
			ingestToken: 'token',
			activateUrl: 'http://localhost:3000/ingest/executionRecording/activate',
			syncUrl: 'http://localhost:3000/ingest/executionRecording/sync',
			recordingsUrl: 'http://localhost:3000/ingest/executionRecording/recordings',
			sdkName: '@rasputin-ai/node',
			sdkVersion: '0.0.0',
			release: 'abcdef0',
			mode: 'adaptive',
			scrubPII: true,
			fetch: fetchImpl,
			pollIntervalMs: 60_000,
			pollJitterMs: 0,
		});
		coordinators.push(coordinator);
		coordinator.observeType('job:sync');
		await coordinator.flush(1_000);
		expect(received[0]?.body).toMatchObject({
			instance: { reported_settings: { scrubPII: true } },
		});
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
							scrubPII: true,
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
			scrubPII: true,
		});
		expect(session?.serializer).toBeDefined();
		expect(session?.serializer?.serialize({ a: { b: { c: { d: 1 } } } })).toEqual({
			a: { b: { c: { d: 1 } } },
		});
	});

	test('busy catalog entries that change during sync do not hide later types', async () => {
		const batches: string[][] = [];
		let coordinator: ReturnType<typeof createCoordinator>;
		const catalogKeys = (body: unknown): string[] => {
			if (!body || typeof body !== 'object' || !('types' in body) || !Array.isArray(body.types)) {
				return [];
			}
			const keys: string[] = [];
			for (const entry of body.types) {
				if (!entry || typeof entry !== 'object' || !('execution_key' in entry)) continue;
				if (typeof entry.execution_key !== 'string') continue;
				keys.push(entry.execution_key);
			}
			return keys;
		};
		coordinator = createCoordinator(async (input, init) => {
			if (String(input).endsWith('/sync')) {
				const keys = catalogKeys(parseBody(init));
				if (keys.length > 0) {
					batches.push(keys);
					for (const key of keys) coordinator.observeType(key);
				}
			}
			return Response.json({ activations: [], sessions: [] });
		});
		for (let index = 0; index < 64; index++) coordinator.observeType(`job:hot-${index}`);
		coordinator.observeType('job:cold');
		await coordinator.flush(1_000);
		await coordinator.flush(1_000);
		expect(batches[0]?.includes('job:cold')).toBe(false);
		expect(batches.some((keys) => keys.includes('job:cold'))).toBe(true);
	});

	test('close reports an unflushed execution catalog', async () => {
		const syncBodies: unknown[] = [];
		const coordinator = createCoordinator(async (input, init) => {
			if (String(input).endsWith('/sync')) syncBodies.push(parseBody(init));
			return Response.json({ activations: [], sessions: [] });
		});
		coordinator.observeType('job:short-lived');
		await coordinator.close();
		expect(syncBodies).toHaveLength(1);
		expect(JSON.stringify(syncBodies[0])).toContain('job:short-lived');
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
				mode: 'adaptive',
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
			{ enabled: true, adaptive: { enabled: true } },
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
