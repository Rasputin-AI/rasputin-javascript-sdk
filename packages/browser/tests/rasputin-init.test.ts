import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { browserRuntimeIsInstalled, uninstallBrowserRuntime } from '../src/browser-runtime.ts';
import { RasputinInit } from '../src/index.ts';
import { resetBrowserHandlerDedup } from '../src/install-browser-handlers.ts';

const SLOT = Symbol.for('rasputin.browser.client.v1');
const TEST_DSN = 'http://rdn_test@localhost/proj_test';
const TEST_RELEASE = 'a39498e31207580763ebac2c752a82fdb30b133b';
const TEST_ENVIRONMENT = 'local' as const;
const TEST_BUILD_ID = 'b_test_compile';

const required = {
	dsn: TEST_DSN,
	release: TEST_RELEASE,
	environment: TEST_ENVIRONMENT,
};

const resetProduct = async () => {
	const slot = Reflect.get(globalThis, SLOT);
	if (slot && typeof slot === 'object' && 'client' in slot) {
		const client = Reflect.get(slot, 'client');
		if (client && typeof client === 'object' && 'close' in client) {
			const close = Reflect.get(client, 'close');
			if (typeof close === 'function') await close();
		}
	}
	Reflect.deleteProperty(globalThis, SLOT);
	uninstallBrowserRuntime();
	resetBrowserHandlerDedup();
};

beforeEach(async () => {
	await resetProduct();
});

afterEach(async () => {
	await resetProduct();
});

describe('RasputinInit', () => {
	test('blank DSN is inert', () => {
		const client = RasputinInit({ ...required, dsn: '   ', logSuccess: false });
		expect(client.verifyConfiguration()).toMatchObject({
			enabled: false,
			reason: 'missing_dsn',
			recorder: 'inert',
			handlersInstalled: false,
			ingestEnabled: false,
		});
		expect(browserRuntimeIsInstalled()).toBe(false);
		client.captureException(new Error('should not send'));
		expect(client.getStats().transport.enqueued).toBe(0);
	});

	test('enabled false is inert', () => {
		const client = RasputinInit({
			...required,
			enabled: false,
			logSuccess: false,
		});
		expect(client.verifyConfiguration().reason).toBe('disabled');
		expect(browserRuntimeIsInstalled()).toBe(false);
	});

	test('project API keys are rejected as invalid DSNs', () => {
		const client = RasputinInit({ ...required, dsn: 'rp_server_secret', logSuccess: false });
		expect(client.verifyConfiguration().reason).toBe('invalid_dsn');
		expect(browserRuntimeIsInstalled()).toBe(false);
	});

	test('valid DSN installs a recorder and does not throw', async () => {
		const sent: Array<{ body: unknown; authorization: string | null }> = [];
		const client = RasputinInit({
			...required,
			logSuccess: false,
			installGlobalHandlers: false,
			...{
				buildId: TEST_BUILD_ID,
				ingest: true,
				fetch: async (_url: string, init?: RequestInit) => {
					sent.push({
						body: init?.body,
						authorization: new Headers(init?.headers).get('authorization'),
					});
					return { status: 200, ok: true };
				},
			},
		});
		expect(client.verifyConfiguration()).toMatchObject({
			enabled: true,
			reason: 'ok',
			recorder: 'active',
			release: TEST_RELEASE,
			environment: TEST_ENVIRONMENT,
			buildId: TEST_BUILD_ID,
		});
		expect(client.getStats()).toMatchObject({
			release: TEST_RELEASE,
			buildId: TEST_BUILD_ID,
		});
		const error = new Error('browser boom');
		client.captureException(error);
		expect(client.getStats().transport.enqueued).toBe(1);
		await client.flush();
		expect(sent.length).toBe(1);
		expect(sent[0]?.authorization).toBe('Bearer rdn_test');
		const body = JSON.parse(String(sent[0]?.body)) as {
			events: Array<{
				origin?: string;
				release?: string;
				runtime_state?: { execution?: { kind?: string } };
			}>;
			sdk_name?: string;
		};
		expect(body.sdk_name).toBe('@rasputin-ai/browser');
		expect(body.events[0]?.origin).toBe('client');
		expect(body.events[0]?.release).toBe(TEST_RELEASE);
		expect(body.events[0]?.release).not.toBe(TEST_BUILD_ID);
	});

	test('repeats over the burst cap flush as a summary', async () => {
		const sent: unknown[] = [];
		const client = RasputinInit({
			...required,
			logSuccess: false,
			installGlobalHandlers: false,
			...{
				buildId: TEST_BUILD_ID,
				ingest: true,
				fetch: async (_url: string, init?: RequestInit) => {
					sent.push(init?.body);
					return { status: 200, ok: true };
				},
			},
		});
		const stackAt = (query: string) =>
			`TypeError: burst\n    at boom (http://localhost:3005/src/lib/foo.ts${query}:24:8)`;
		for (let i = 0; i < 3; i += 1) {
			const error = new TypeError('burst');
			error.stack = stackAt(`?t=${i + 1}`);
			client.captureException(error);
		}
		expect(client.getStats().transport.enqueued).toBe(1);
		await client.flush();
		expect(sent).toHaveLength(1);
		const body = JSON.parse(String(sent[0])) as {
			events: unknown[];
			summaries: Array<{ count: number; origin?: string }>;
		};
		expect(body.events).toHaveLength(1);
		expect(body.summaries).toHaveLength(1);
		expect(body.summaries[0]?.count).toBe(2);
		expect(body.summaries[0]?.origin).toBe('client');
	});

	test('the same Error object is captured once across channels', async () => {
		const client = RasputinInit({
			...required,
			logSuccess: false,
			installGlobalHandlers: false,
			...{
				buildId: TEST_BUILD_ID,
				ingest: true,
				fetch: async () => ({ status: 200, ok: true }),
			},
		});
		const error = new Error('once');
		client.captureException(error);
		client.captureException(error);
		expect(client.getStats().transport.enqueued).toBe(1);
	});

	test('repeated init is refcounted and does not duplicate transport', async () => {
		const first = RasputinInit({
			...required,
			logSuccess: false,
			installGlobalHandlers: false,
			...{ buildId: TEST_BUILD_ID, ingest: false },
		});
		const second = RasputinInit({
			...required,
			dsn: 'http://rdn_other@localhost/proj_other',
			logSuccess: false,
		});
		expect(second).toBe(first);
		await first.close();
		expect(first.verifyConfiguration().enabled).toBe(true);
		await second.close();
	});

	test('successful init does not enqueue transport work', async () => {
		const sent: unknown[] = [];
		const client = RasputinInit({
			...required,
			logSuccess: false,
			installGlobalHandlers: false,
			...{
				buildId: TEST_BUILD_ID,
				ingest: true,
				fetch: async (_url: string, init?: RequestInit) => {
					sent.push(init?.body);
					return { status: 200, ok: true };
				},
			},
		});
		expect(client.getStats().transport.enqueued).toBe(0);
		await client.flush();
		expect(sent).toEqual([]);
		await client.close();
	});

	test('valid release and environment activate the SDK', () => {
		const client = RasputinInit({
			...required,
			logSuccess: false,
			installGlobalHandlers: false,
		});
		expect(client.verifyConfiguration()).toMatchObject({
			enabled: true,
			reason: 'ok',
			recorder: 'active',
			release: TEST_RELEASE,
			environment: TEST_ENVIRONMENT,
		});
		expect(browserRuntimeIsInstalled()).toBe(true);
	});

	test('blank release is inert', () => {
		const client = RasputinInit({
			...required,
			release: '   ',
			logSuccess: false,
		});
		expect(client.verifyConfiguration()).toMatchObject({
			enabled: false,
			reason: 'missing_release',
			recorder: 'inert',
			handlersInstalled: false,
			ingestEnabled: false,
			release: null,
		});
		expect(browserRuntimeIsInstalled()).toBe(false);
		client.captureException(new Error('should not send'));
		expect(client.getStats().transport.enqueued).toBe(0);
	});

	test('blank environment is inert', () => {
		const options = { ...required, logSuccess: false };
		Object.assign(options, { environment: '\t\n' });
		const client = RasputinInit(options);
		expect(client.verifyConfiguration()).toMatchObject({
			enabled: false,
			reason: 'missing_environment',
			recorder: 'inert',
			handlersInstalled: false,
			ingestEnabled: false,
			environment: null,
		});
		expect(browserRuntimeIsInstalled()).toBe(false);
		client.captureException(new Error('should not send'));
		expect(client.getStats().transport.enqueued).toBe(0);
	});

	test('invalid environment is inert', () => {
		const options = { ...required, logSuccess: false };
		Object.assign(options, { environment: 'development' });
		const client = RasputinInit(options);
		expect(client.verifyConfiguration()).toMatchObject({
			enabled: false,
			reason: 'invalid_environment',
			recorder: 'inert',
			handlersInstalled: false,
			ingestEnabled: false,
			environment: null,
		});
		expect(browserRuntimeIsInstalled()).toBe(false);
		client.captureException(new Error('should not send'));
		expect(client.getStats().transport.enqueued).toBe(0);
	});
});
