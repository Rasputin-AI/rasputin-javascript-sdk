import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RasputinBrowserClient } from '@rasputin-ai/browser';
import { error, type HandleClientError, isHttpError, type NavigationEvent } from '@sveltejs/kit';
import { rasputinClientHooks } from '../src/client/hooks';
import type { RasputinSvelteKitClientOptions } from '../src/client/options';

const stubClient = (
	captureException: RasputinBrowserClient['captureException'] = () => {},
): RasputinBrowserClient => ({
	captureException,
	flush: async () => {},
	close: async () => {},
	getStats: () => ({
		enabled: false,
		release: null,
		buildId: null,
		transport: {
			queued: 0,
			enqueued: 0,
			droppedIncoming: 0,
			droppedQueued: 0,
			droppedKeepalive: 0,
			droppedTotal: 0,
			flushesStarted: 0,
			sendAttempts: 0,
			sendRetries: 0,
			batchesSucceeded: 0,
			batchesDropped: 0,
			batchesFailed: 0,
			networkErrors: 0,
			rateLimitedResponses: 0,
			serverErrorResponses: 0,
			lastFailureKind: null,
			lastFailureStatusCode: null,
		},
		recorder: {
			active: false,
			functionCallsObserved: 0,
			functionCallsCaptured: 0,
			successfulExecutionsDiscarded: 0,
			errorSnapshots: 0,
			capturedExecutions: 0,
			degradedExecutions: 0,
		},
		instrumentation: {
			functions: 0,
			full: 0,
			structure: 0,
			skip: 0,
			reactiveSparse: 0,
			verificationFailed: 0,
		},
	}),
	verifyConfiguration: () => ({
		enabled: false,
		reason: 'disabled',
		recorder: 'inert',
		handlersInstalled: false,
		ingestEnabled: false,
		release: null,
		buildId: null,
		buildIdentity: 'missing',
		environment: null,
	}),
});

const clientDir = join(import.meta.dir, '../src/client');

const fakeEvent = { url: new URL('http://localhost/') } as NavigationEvent;

describe('rasputinClientHooks', () => {
	test('client sources cannot mention projectApiKey', () => {
		for (const file of ['hooks.ts', 'options.ts']) {
			const source = readFileSync(join(clientDir, file), 'utf8');
			expect(source).not.toMatch(/projectApiKey\s*[?:]/);
			expect(source).not.toContain('@rasputin-ai/node');
		}
	});

	test('init runs the user init exactly once and preserves its return', async () => {
		let created = 0;
		let inits = 0;
		const done = Promise.resolve();
		const hooks = rasputinClientHooks(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				environment: 'local',
				release: 'abcdef0',
				init: () => {
					inits += 1;
					return done;
				},
			},
			{
				createClient: () => {
					created += 1;
					return stubClient();
				},
			},
		);
		expect(hooks.init()).toBe(done);
		expect(created).toBe(1);
		expect(inits).toBe(1);
	});

	test('handleError skips HttpError and plain objects from Kit', async () => {
		const captured: unknown[] = [];
		const hooks = rasputinClientHooks(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				environment: 'local',
				release: 'abcdef0',
			},
			{
				createClient: () =>
					stubClient((error) => {
						captured.push(error);
					}),
			},
		);
		hooks.init();
		try {
			error(500, 'nope');
		} catch (thrown) {
			expect(isHttpError(thrown)).toBe(true);
			await hooks.handleError({
				error: thrown,
				event: fakeEvent,
				status: 500,
				message: 'Internal Error',
			});
		}
		await hooks.handleError({
			error: { type: 'error', error: { message: 'Internal Error' }, status: 500 },
			event: fakeEvent,
			status: 500,
			message: 'Internal Error',
		});
		await hooks.handleError({
			error: { nested: true },
			event: fakeEvent,
			status: 500,
			message: 'Internal Error',
		});
		expect(captured).toEqual([]);
	});

	test('handleError captures once then runs the user hook with the same input', async () => {
		const captured: unknown[] = [];
		const boom = new TypeError('client boom');
		const input = {
			error: boom,
			event: fakeEvent,
			status: 500,
			message: 'Internal Error',
		};
		let seen: unknown;
		const hooks = rasputinClientHooks(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				environment: 'local',
				release: 'abcdef0',
				handleError: ((value) => {
					seen = value;
					return { message: 'user' };
				}) as HandleClientError,
			},
			{
				createClient: () =>
					stubClient((error) => {
						captured.push(error);
					}),
			},
		);
		hooks.init();
		expect(await hooks.handleError(input)).toEqual({ message: 'user' });
		expect(captured).toEqual([boom]);
		expect(seen).toBe(input);
	});

	test('Rasputin capture failure does not skip the user handleError', async () => {
		let ran = 0;
		const hooks = rasputinClientHooks(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				environment: 'local',
				release: 'abcdef0',
				handleError: () => {
					ran += 1;
					return { message: 'ok' };
				},
			},
			{
				createClient: () =>
					stubClient(() => {
						throw new Error('sdk failed');
					}),
			},
		);
		hooks.init();
		expect(
			await hooks.handleError({
				error: new Error('app'),
				event: fakeEvent,
				status: 500,
				message: 'Internal Error',
			}),
		).toEqual({ message: 'ok' });
		expect(ran).toBe(1);
	});

	test('installs browser global handlers by default', () => {
		let seen: RasputinSvelteKitClientOptions | undefined;
		const hooks = rasputinClientHooks(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				environment: 'local',
				release: 'abcdef0',
			},
			{
				createClient: (options) => {
					seen = options;
					return stubClient();
				},
			},
		);
		hooks.init();
		expect(seen?.installGlobalHandlers).toBe(true);
	});

	test('leaves browser global handlers off when asked', () => {
		let seen: RasputinSvelteKitClientOptions | undefined;
		const hooks = rasputinClientHooks(
			{
				dsn: 'http://rdn_test@localhost/proj_test',
				environment: 'local',
				release: 'abcdef0',
				installGlobalHandlers: false,
			},
			{
				createClient: (options) => {
					seen = options;
					return stubClient();
				},
			},
		);
		hooks.init();
		expect(seen?.installGlobalHandlers).toBe(false);
	});
});
