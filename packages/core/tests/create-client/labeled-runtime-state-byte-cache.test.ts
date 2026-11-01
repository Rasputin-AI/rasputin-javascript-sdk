import { afterEach, describe, expect, test } from 'bun:test';
import { createClient, queuedEventBytes } from '../../src/create-client/create-client';
import type {
	CreateClientHooks,
	RasputinOptions,
} from '../../src/create-client/create-client-types';
import { resolveRuntimeEvidence } from '../../src/create-client/resolve-runtime-evidence';
import { createIngestEvent } from '../../src/create-ingest-event/create-ingest-event';
import type { IngestEvent } from '../../src/create-ingest-event/create-ingest-event-types';
import type { RuntimeExecutionState } from '../../src/create-ingest-event/runtime-execution-state-types';
import { createQueue } from '../../src/transport/transport-queue';
import type { TransportFetch } from '../../src/transport/transport-types';

const RUNTIME_STATE_ENCODED_BYTES = Symbol.for('rasputin.runtime_state_encoded_bytes');
const LOCAL_API = 'http://localhost:3000';
const INGEST_URL = `${LOCAL_API}/ingest`;

const jsonUtf8Bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

const cachedBytes = (state: RuntimeExecutionState | undefined) => {
	if (!state) return undefined;
	const value = Reflect.get(state, RUNTIME_STATE_ENCODED_BYTES);
	return typeof value === 'number' ? value : undefined;
};

const withEncodedBytesCache = (state: RuntimeExecutionState, bytes = jsonUtf8Bytes(state)) => {
	Object.defineProperty(state, RUNTIME_STATE_ENCODED_BYTES, {
		value: bytes,
		enumerable: false,
		configurable: true,
	});
	return state;
};

const sampleState = (
	request?: RuntimeExecutionState['execution']['request'],
): RuntimeExecutionState => ({
	version: 4,
	captureProfile: {
		source: 'scope-only',
		functionBoundaries: 'full',
		functionValues: 'full',
		timings: 'full',
	},
	executionId: 'exec-cache',
	startedAt: '2026-08-25T10:00:00.000Z',
	durationMs: 7,
	execution: { kind: 'http', name: 'api', ...(request ? { request } : {}) },
	functions: [{ functionId: 'f', name: 'handle' }],
	events: [
		{ type: 'function_enter', callId: 1, functionId: 'f', timestampMs: 0 },
		{
			type: 'function_exit',
			callId: 1,
			timestampMs: 4,
			returnValue: { payload: 'x'.repeat(64) },
		},
	],
});

const sampleEvent = (runtimeState?: RuntimeExecutionState): IngestEvent => {
	const event = createIngestEvent({
		error: new Error('labeled-cache'),
		frames: [],
		environment: 'local',
		resolution: 'none',
		release: 'abcdef0',
		origin: 'server',
		occurredAt: '2026-07-29T12:00:00.000Z',
	});
	if (runtimeState) event.runtime_state = runtimeState;
	return event;
};

const labeledState = (
	request: NonNullable<Parameters<typeof resolveRuntimeEvidence>[0]>['request'],
	original = withEncodedBytesCache(sampleState({ method: 'GET', route: '/short', status: 200 })),
) => {
	const originalRequest = original.execution.request
		? { ...original.execution.request }
		: undefined;
	const originalCache = cachedBytes(original);
	const labeled = resolveRuntimeEvidence({ runtimeState: original, request }, {});
	expect(original.execution.request).toEqual(originalRequest);
	expect(cachedBytes(original)).toBe(originalCache);
	return { original, labeled };
};

describe('labeled runtime-state byte cache', () => {
	test('adds request labels to an uncached snapshot without inventing a cache', () => {
		const original = sampleState();
		const labeled = resolveRuntimeEvidence(
			{ runtimeState: original, request: { method: 'POST', route: '/users/:id', status: 500 } },
			{},
		);
		expect(cachedBytes(original)).toBeUndefined();
		expect(cachedBytes(labeled)).toBeUndefined();
		expect(labeled?.execution.request).toEqual({
			method: 'POST',
			route: '/users/:id',
			status: 500,
		});
		expect(queuedEventBytes(sampleEvent(labeled))).toBe(jsonUtf8Bytes(sampleEvent(labeled)));
	});

	test('adds labels onto a cached snapshot', () => {
		const { original, labeled } = labeledState({ route: '/users/:id', status: 500 });
		expect(labeled).toBeDefined();
		expect(labeled).not.toBe(original);
		expect(labeled?.execution.request).toEqual({
			method: 'GET',
			route: '/users/:id',
			status: 500,
		});
		expect(cachedBytes(labeled)).toBe(jsonUtf8Bytes(labeled));
		expect(queuedEventBytes(sampleEvent(labeled))).toBe(jsonUtf8Bytes(sampleEvent(labeled)));
	});

	test('charges a longer replacement against the cache', () => {
		const { labeled } = labeledState({ route: `/items/${'a'.repeat(400)}` });
		expect(cachedBytes(labeled)).toBe(jsonUtf8Bytes(labeled));
		expect(queuedEventBytes(sampleEvent(labeled))).toBe(jsonUtf8Bytes(sampleEvent(labeled)));
	});

	test('credits a shorter replacement against the cache', () => {
		const original = withEncodedBytesCache(
			sampleState({ method: 'GET', route: `/items/${'b'.repeat(400)}`, status: 200 }),
		);
		const { labeled } = labeledState({ route: '/' }, original);
		expect(labeled?.execution.request?.route).toBe('/');
		const labeledCache = cachedBytes(labeled);
		expect(labeledCache).toBe(jsonUtf8Bytes(labeled));
		expect(labeledCache).toBeLessThan(jsonUtf8Bytes(original));
		expect(queuedEventBytes(sampleEvent(labeled))).toBe(jsonUtf8Bytes(sampleEvent(labeled)));
	});

	test('accounts for a status-only change', () => {
		const { labeled } = labeledState({ status: 4 });
		expect(labeled?.execution.request?.status).toBe(4);
		expect(cachedBytes(labeled)).toBe(jsonUtf8Bytes(labeled));
		expect(queuedEventBytes(sampleEvent(labeled))).toBe(jsonUtf8Bytes(sampleEvent(labeled)));
	});

	test('accounts for Unicode in replaced labels', () => {
		const original = withEncodedBytesCache(
			sampleState({ method: 'GET', route: '/café', status: 200 }),
		);
		const { labeled } = labeledState({ route: '/café/☃/日本語' }, original);
		expect(cachedBytes(labeled)).toBe(jsonUtf8Bytes(labeled));
		expect(queuedEventBytes(sampleEvent(labeled))).toBe(jsonUtf8Bytes(sampleEvent(labeled)));
	});

	test('accounts for JSON-escaped characters in replaced labels', () => {
		const original = withEncodedBytesCache(
			sampleState({ method: 'GET', route: '/plain', status: 200 }),
		);
		const { labeled } = labeledState({ route: '/a"b\\c\n\t' }, original);
		expect(cachedBytes(labeled)).toBe(jsonUtf8Bytes(labeled));
		expect(queuedEventBytes(sampleEvent(labeled))).toBe(jsonUtf8Bytes(sampleEvent(labeled)));
	});

	test('keeps the cached size when execution metadata is unchanged', () => {
		const original = withEncodedBytesCache(
			sampleState({ method: 'GET', route: '/short', status: 200 }),
		);
		const originalCache = cachedBytes(original);
		const { labeled } = labeledState({ method: 'GET', route: '/short', status: 200 }, original);
		expect(cachedBytes(labeled)).toBe(originalCache);
		expect(cachedBytes(labeled)).toBe(jsonUtf8Bytes(labeled));
		expect(queuedEventBytes(sampleEvent(labeled))).toBe(jsonUtf8Bytes(sampleEvent(labeled)));
	});

	test('omits the copied cache when the metadata delta cannot be measured', () => {
		const original = withEncodedBytesCache(sampleState({ method: 'GET', route: '/short' }));
		const originalCache = cachedBytes(original);
		const labeled = resolveRuntimeEvidence(
			{
				runtimeState: original,
				request: { route: 1n as unknown as string },
			},
			{},
		);
		expect(cachedBytes(original)).toBe(originalCache);
		expect(cachedBytes(labeled)).toBeUndefined();
		expect(queuedEventBytes(sampleEvent(labeled))).toBeUndefined();
	});

	test('stringifies the full event when runtime state is uncached', () => {
		const event = sampleEvent(sampleState({ route: '/uncached' }));
		expect(queuedEventBytes(event)).toBe(jsonUtf8Bytes(event));
	});

	test('stringifies the full event when runtime state is absent', () => {
		const event = sampleEvent();
		expect(queuedEventBytes(event)).toBe(jsonUtf8Bytes(event));
	});

	test('isolates queued-byte accounting failures', () => {
		const event = sampleEvent();
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		event.runtime_state = circular as unknown as RuntimeExecutionState;
		expect(queuedEventBytes(event)).toBeUndefined();
	});
});

describe('transport limits with labeled cached runtime state', () => {
	test('queue admission uses the labeled event JSON size', () => {
		const { labeled } = labeledState({ route: `/wide/${'w'.repeat(800)}` });
		const event = sampleEvent(labeled);
		const actual = jsonUtf8Bytes(event);
		expect(queuedEventBytes(event)).toBe(actual);

		const rejects = createQueue(10, actual - 1);
		rejects.enqueue({
			kind: 'event',
			event,
			priority: 'first',
			rawFrames: [],
			encodedBytes: queuedEventBytes(event),
		});
		expect(rejects.size()).toBe(0);
		expect(rejects.getStats().droppedIncoming).toBe(1);

		const admits = createQueue(10, actual);
		admits.enqueue({
			kind: 'event',
			event,
			priority: 'first',
			rawFrames: [],
			encodedBytes: queuedEventBytes(event),
		});
		expect(admits.size()).toBe(1);
		expect(admits.getStats().droppedIncoming).toBe(0);
	});

	test('batch draining stops before exceeding the byte budget', () => {
		const { labeled } = labeledState({ route: `/batch/${'n'.repeat(200)}` });
		const first = sampleEvent(labeled);
		const second = sampleEvent(labeled);
		const encoded = queuedEventBytes(first);
		expect(encoded).toBe(jsonUtf8Bytes(first));

		const queue = createQueue(10);
		queue.enqueue({
			kind: 'event',
			event: first,
			priority: 'first',
			rawFrames: [],
			encodedBytes: encoded,
		});
		queue.enqueue({
			kind: 'event',
			event: second,
			priority: 'first',
			rawFrames: [],
			encodedBytes: queuedEventBytes(second),
		});

		const drained = queue.drain(10, encoded);
		expect(drained).toHaveLength(1);
		expect(queue.size()).toBe(1);
	});
});

describe('createClient labeled cache accounting', () => {
	const clients: ReturnType<typeof createClient>[] = [];

	afterEach(async () => {
		while (clients.length) {
			await clients.pop()?.close();
		}
	});

	const clientOptions = (): RasputinOptions => ({
		dsn: 'http://rdn_test@localhost/proj_test',
		projectApiKey: 'rp_test',
		environment: 'local',
		release: 'abcdef0',
		apiUrl: LOCAL_API,
		moduleUrl: import.meta.url,
	});

	const client = (hooks: CreateClientHooks = {}) => {
		const created = createClient(clientOptions(), {
			announceDeploy: false,
			installTransportSignalHandlers: false,
			...hooks,
		});
		clients.push(created);
		return created;
	};

	test('sends labeled request metadata without mutating the original snapshot', async () => {
		const received: { url: string; body: unknown }[] = [];
		const fetch: TransportFetch = async (input, init) => {
			received.push({
				url: String(input),
				body: init?.body ? JSON.parse(String(init.body)) : null,
			});
			return Response.json({ ok: true });
		};
		const rasputin = client({ fetch });
		const original = withEncodedBytesCache(sampleState({ method: 'GET', route: '/short' }));
		const originalCache = cachedBytes(original);
		rasputin.captureException(new Error('route failed'), {
			runtimeState: original,
			request: { route: `/probe/${'p'.repeat(300)}`, status: 500 },
		});
		await rasputin.flush(5_000);

		expect(cachedBytes(original)).toBe(originalCache);
		expect(original.execution.request).toEqual({ method: 'GET', route: '/short' });

		const ingest = received.find((item) => item.url === INGEST_URL);
		const body = ingest?.body as { events: IngestEvent[] };
		const event = body.events[0];
		expect(event?.runtime_state?.execution.request).toEqual({
			method: 'GET',
			route: `/probe/${'p'.repeat(300)}`,
			status: 500,
		});
	});

	test('does not throw when labeled-state accounting cannot stringify', () => {
		const rasputin = client({
			fetch: async () => Response.json({ ok: true }),
		});
		const original = withEncodedBytesCache(sampleState({ method: 'GET', route: '/short' }));
		expect(() =>
			rasputin.captureException(new Error('bigint-route'), {
				runtimeState: original,
				request: { route: 1n as unknown as string },
			}),
		).not.toThrow();
	});
});
