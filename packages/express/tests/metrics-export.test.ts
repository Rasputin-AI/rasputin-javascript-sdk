import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { gunzipSync } from 'node:zlib';
import {
	type FunctionMetricsBatch,
	type TransportFetch,
	validateFunctionMetricsBatch,
} from '@rasputin-ai/core';
import express, { type NextFunction, type Request, type Response } from 'express';
import { RasputinInit } from '../src/rasputin-init';
import { closeServer, listenExpress } from './listen-express';

const LOCAL_API = 'http://localhost:3000';
const EXECUTION_KEY = 'http:GET:/orders/:id';

type IngestFetch = TransportFetch;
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

const recordingFetch = (): { ingestFetch: IngestFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const ingestFetch: IngestFetch = async (input, init) => {
		received.push({ url: String(input), body: parseBody(init?.body) });
		if (String(input).endsWith('/sync')) {
			return Response.json({
				server_time: new Date().toISOString(),
				activations: [],
				sessions: [],
			});
		}
		if (
			String(input).includes('/ingest/functionMetrics') ||
			String(input).includes('/ingest/executionMetrics')
		) {
			return new Response(null, { status: 204 });
		}
		return Response.json({ ok: true });
	};
	return { ingestFetch, received };
};

const functionMetricsBatch = (received: Captured[]): FunctionMetricsBatch => {
	const item = received.find((entry) => entry.url.includes('/ingest/functionMetrics'));
	if (!item) throw new Error('missing function metrics export');
	const text = JSON.stringify(item.body);
	const validated = validateFunctionMetricsBatch(item.body, {
		observedAt: new Date(),
		decodedByteLength: text.length,
	});
	if (!validated.ok) {
		throw new Error(
			`invalid function metrics batch: ${validated.issues.map((issue) => issue.code).join(', ')}`,
		);
	}
	return validated.batch;
};

type MetricsTotalsBatch = {
	execution_types: Array<{ execution_key: string }>;
	minutes: Array<{
		execution_type_index: number;
		started_executions?: number;
		completed_executions?: number;
		failed_executions?: number;
		started_calls?: number;
		completed_calls?: number;
		failed_calls?: number;
		duration_sample_count: number;
	}>;
};

const isMetricsTotalsBatch = (value: unknown): value is MetricsTotalsBatch => {
	if (!value || typeof value !== 'object') return false;
	if (!('execution_types' in value) || !('minutes' in value)) return false;
	if (!Array.isArray(value.execution_types) || !Array.isArray(value.minutes)) return false;
	return value.execution_types.every(
		(entry) =>
			entry &&
			typeof entry === 'object' &&
			'execution_key' in entry &&
			typeof entry.execution_key === 'string',
	);
};

const executionMetricsBatch = (received: Captured[]): MetricsTotalsBatch => {
	const item = received.find((entry) => entry.url.includes('/ingest/executionMetrics'));
	if (!item || !isMetricsTotalsBatch(item.body)) {
		throw new Error('missing execution metrics export');
	}
	return item.body;
};

const ingestEventMessages = (received: Captured[]): string[] => {
	const messages: string[] = [];
	for (const item of received) {
		if (!item.url.endsWith('/ingest')) continue;
		if (!item.body || typeof item.body !== 'object' || !('events' in item.body)) continue;
		if (!Array.isArray(item.body.events)) continue;
		for (const event of item.body.events) {
			if (
				event &&
				typeof event === 'object' &&
				'message' in event &&
				typeof event.message === 'string'
			) {
				messages.push(event.message);
			}
		}
	}
	return messages;
};

const executionKeysOf = (received: Captured[], path: string): string[] => {
	const keys: string[] = [];
	for (const item of received) {
		if (!item.url.includes(path) || !isMetricsTotalsBatch(item.body)) continue;
		for (const entry of item.body.execution_types) keys.push(entry.execution_key);
	}
	return keys;
};

const ingestRoutes = (received: Captured[]): string[] => {
	const routes: string[] = [];
	for (const item of received) {
		if (!item.url.endsWith('/ingest')) continue;
		if (!item.body || typeof item.body !== 'object' || !('events' in item.body)) continue;
		if (!Array.isArray(item.body.events)) continue;
		for (const event of item.body.events) {
			if (
				event &&
				typeof event === 'object' &&
				'request' in event &&
				event.request &&
				typeof event.request === 'object' &&
				'route' in event.request &&
				typeof event.request.route === 'string'
			) {
				routes.push(event.request.route);
			}
		}
	}
	return routes;
};

const totalsForKey = (
	batch: MetricsTotalsBatch,
	kind: 'execution' | 'function',
	key = EXECUTION_KEY,
) => {
	const index = batch.execution_types.findIndex((entry) => entry.execution_key === key);
	expect(index).toBeGreaterThanOrEqual(0);
	const rows = batch.minutes.filter((minute) => minute.execution_type_index === index);
	const started = rows.reduce(
		(sum, minute) =>
			sum + (kind === 'execution' ? (minute.started_executions ?? 0) : (minute.started_calls ?? 0)),
		0,
	);
	const completed = rows.reduce(
		(sum, minute) =>
			sum +
			(kind === 'execution' ? (minute.completed_executions ?? 0) : (minute.completed_calls ?? 0)),
		0,
	);
	const failed = rows.reduce(
		(sum, minute) =>
			sum + (kind === 'execution' ? (minute.failed_executions ?? 0) : (minute.failed_calls ?? 0)),
		0,
	);
	const samples = rows.reduce((sum, minute) => sum + minute.duration_sample_count, 0);
	return { started, completed, failed, samples };
};

describe('Express metrics export', () => {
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

	test('exports function and execution metrics for one success and one failure', async () => {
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
		const loadOrder = created.client.execution.trace('src/orders.ts:loadOrder', (id: string) => {
			if (id === 'fail') throw new Error('order exploded');
			return { id };
		});
		const app = express();
		app.use(created.requestMiddleware);
		app.get('/orders/:id', (req, res) => {
			res.json(loadOrder(String(req.params.id)));
		});
		app.use(created.errorMiddleware);
		app.use((_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
			res.status(500).json({ message: 'handled-by-app' });
		});

		const listening = await listenExpress(app);
		servers.push(listening.server);
		const ok = await fetch(`${listening.origin}/orders/ok`);
		const failed = await fetch(`${listening.origin}/orders/fail`);
		await created.client.flush(5_000);

		expect(ok.status).toBe(200);
		expect(failed.status).toBe(500);

		expect(ingestEventMessages(received)).toEqual(['order exploded']);

		const functions = totalsForKey(functionMetricsBatch(received), 'function');
		expect(functions).toEqual({ started: 2, completed: 2, failed: 1, samples: 2 });

		const executions = totalsForKey(executionMetricsBatch(received), 'execution');
		expect(executions).toEqual({ started: 2, completed: 2, failed: 1, samples: 2 });
	});

	test('groups nested regex and static mounts by the registered leaf', async () => {
		const { ingestFetch, received } = recordingFetch();
		const created = RasputinInit(
			{
				dsn: 'http://rdn_nested_regex@localhost/proj_nested_regex',
				projectApiKey: 'rp_nested_regex',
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
		const loadSettings = created.client.execution.trace('src/settings.ts:loadSettings', () => {
			throw new Error('settings exploded');
		});
		const settings = express.Router();
		settings.get('/settings', () => loadSettings());
		const api = express.Router();
		api.use('/api', settings);
		const app = express();
		app.use(created.requestMiddleware);
		app.use(/^\/org-[^/]+/, api);
		app.use(created.errorMiddleware);
		app.use((_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
			res.status(500).json({ message: 'handled-by-app' });
		});

		const listening = await listenExpress(app);
		servers.push(listening.server);
		const first = await fetch(`${listening.origin}/org-alpha/api/settings`);
		const second = await fetch(`${listening.origin}/org-beta/api/settings`);
		await created.client.flush(5_000);

		expect(first.status).toBe(500);
		expect(second.status).toBe(500);
		expect(ingestEventMessages(received)).toEqual(['settings exploded', 'settings exploded']);
		expect(ingestRoutes(received)).toEqual(['/settings', '/settings']);

		const key = 'http:GET:/settings';
		const functionKeys = executionKeysOf(received, '/ingest/functionMetrics');
		const executionKeys = executionKeysOf(received, '/ingest/executionMetrics');
		expect(functionKeys).toEqual([key]);
		expect(executionKeys).toEqual([key]);
		expect([...functionKeys, ...executionKeys, ...ingestRoutes(received)].join('\0')).not.toContain(
			'alpha',
		);
		expect([...functionKeys, ...executionKeys, ...ingestRoutes(received)].join('\0')).not.toContain(
			'beta',
		);

		expect(totalsForKey(functionMetricsBatch(received), 'function', key)).toEqual({
			started: 2,
			completed: 2,
			failed: 2,
			samples: 2,
		});
		expect(totalsForKey(executionMetricsBatch(received), 'execution', key)).toEqual({
			started: 2,
			completed: 2,
			failed: 2,
			samples: 2,
		});
	});
});
