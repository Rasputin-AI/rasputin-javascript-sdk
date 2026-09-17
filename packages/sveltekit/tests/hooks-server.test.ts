import { afterEach, describe, expect, test } from 'bun:test';
import type { Handle, HandleServerError, RequestEvent } from '@sveltejs/kit';
import { error, isHttpError, isRedirect, redirect } from '@sveltejs/kit';
import { node } from '../src/runtime/node';
import { rasputinServerHooks } from '../src/server/hooks';
import { type ServerRuntime, unusedErrorObservation } from '../src/shared/server-runtime';

const LOCAL_API = 'http://127.0.0.1:1';

type Captured = { error: unknown; context?: { request?: { route?: string; status?: number } } };

const fakeEvent = (route: string, method = 'GET'): RequestEvent =>
	({
		request: new Request(`http://localhost${route}`, { method }),
		route: { id: route },
	}) as RequestEvent;

const resolveOk = async () => new Response('ok', { status: 200 });

describe('rasputinServerHooks', () => {
	const runtimes: ServerRuntime[] = [];

	afterEach(async () => {
		while (runtimes.length) {
			await runtimes.pop()?.close();
		}
	});

	const hooksWith = (
		input: Omit<Parameters<typeof rasputinServerHooks>[0], 'server'> & {
			server?: ServerRuntime;
		},
	) => {
		const server =
			input.server ??
			node(
				{
					dsn: 'http://rdn_test@localhost/proj_test',
					projectApiKey: 'rp_test',
					environment: 'test',
					release: 'abcdef0',
					apiUrl: LOCAL_API,
					moduleUrl: import.meta.url,
					logSuccess: false,
				},
				{
					announceDeploy: false,
					installTransportSignalHandlers: false,
					installGlobalHandlers: false,
				},
			);
		runtimes.push(server);
		return rasputinServerHooks({ ...input, server });
	};

	test('user handle runs exactly once and returns the same Response', async () => {
		let ran = 0;
		const response = new Response('body', { status: 201 });
		const event = fakeEvent('/once');
		const hooks = hooksWith({
			handle: (({ event: received, resolve }) => {
				ran += 1;
				expect(received).toBe(event);
				expect(resolve).toBe(resolveOk);
				return response;
			}) as Handle,
		});
		const result = await hooks.handle({ event, resolve: resolveOk as never });
		expect(result).toBe(response);
		expect(ran).toBe(1);
	});

	test('preserves thrown identity from the user handle', async () => {
		const boom = new TypeError('handle boom');
		const hooks = hooksWith({
			handle: () => {
				throw boom;
			},
		});
		try {
			await hooks.handle({ event: fakeEvent('/throw'), resolve: resolveOk as never });
			throw new Error('expected throw');
		} catch (error) {
			expect(error).toBe(boom);
		}
	});

	test('does not treat redirects or http errors as unexpected', async () => {
		const captured: unknown[] = [];
		const server: ServerRuntime = {
			start: () => {},
			createRequestScope: () => ({
				run: (callback) => callback(),
				observeError: (error) => {
					captured.push(error);
					return unusedErrorObservation();
				},
				finish: () => {},
			}),
			captureException: (error) => {
				captured.push(error);
			},
			flush: async () => {},
			close: async () => {},
		};
		const hooks = hooksWith({ server });

		try {
			redirect(303, '/login');
		} catch (thrown) {
			expect(isRedirect(thrown)).toBe(true);
			try {
				await hooks.handle({
					event: fakeEvent('/redirect'),
					resolve: () => {
						throw thrown;
					},
				});
			} catch (error) {
				expect(error).toBe(thrown);
			}
			await hooks.handleError({
				error: thrown,
				event: fakeEvent('/redirect'),
				status: 303,
				message: 'Redirect',
			});
		}

		try {
			error(404, 'missing');
		} catch (thrown) {
			expect(isHttpError(thrown)).toBe(true);
			try {
				await hooks.handle({
					event: fakeEvent('/missing'),
					resolve: () => {
						throw thrown;
					},
				});
			} catch (error) {
				expect(error).toBe(thrown);
			}
			await hooks.handleError({
				error: thrown,
				event: fakeEvent('/missing'),
				status: 404,
				message: 'Not Found',
			});
		}

		expect(captured).toEqual([]);
	});

	test('handleError finds the request scope when SvelteKit spreads a traced event', async () => {
		const associated: unknown[] = [];
		const event = fakeEvent('/traced');
		const server: ServerRuntime = {
			start: () => {},
			createRequestScope: () => ({
				run: (callback) => callback(),
				observeError: (error) => {
					associated.push(error);
					return unusedErrorObservation();
				},
				finish: () => {},
			}),
			captureException: () => {},
			flush: async () => {},
			close: async () => {},
		};
		const hooks = hooksWith({ server });
		await hooks.handle({ event, resolve: resolveOk as never });
		const tracedEvent = { ...event, tracing: { enabled: false } } as RequestEvent;
		const boom = new Error('traced-boom');
		await hooks.handleError({
			error: boom,
			event: tracedEvent,
			status: 500,
			message: 'Internal Error',
		});
		expect(associated).toEqual([boom]);
	});

	test('unexpected handleError captures once against the request event', async () => {
		const captured: Captured[] = [];
		const boom = new TypeError('load failed');
		const event = fakeEvent('/orders');
		const server: ServerRuntime = {
			start: () => {},
			createRequestScope: () => ({
				run: (callback) => callback(),
				observeError: () => unusedErrorObservation(),
				finish: () => {},
			}),
			captureException: (error, context) => {
				captured.push({ error, context });
			},
			flush: async () => {},
			close: async () => {},
		};
		const hooks = hooksWith({
			server,
			handleError: ((input) => ({ message: input.message })) as HandleServerError,
		});
		await hooks.handle({ event, resolve: resolveOk as never });
		await hooks.handleError({
			error: boom,
			event,
			status: 500,
			message: 'Internal Error',
		});
		expect(captured).toHaveLength(1);
		expect(captured[0]?.error).toBe(boom);
		expect(captured[0]?.context?.request).toMatchObject({
			route: '/orders',
			status: 500,
		});
	});

	test('concurrent requests keep separate scopes', async () => {
		const associated: Array<{ route: string; error: unknown }> = [];
		const scopes = new Map<string, { route: string }>();
		const server: ServerRuntime = {
			start: () => {},
			createRequestScope: (request) => {
				const route = request.route ?? '';
				scopes.set(route, { route });
				return {
					run: (callback) => callback(),
					observeError: (error) => {
						associated.push({ route, error });
						return unusedErrorObservation();
					},
					finish: () => {},
				};
			},
			captureException: () => {},
			flush: async () => {},
			close: async () => {},
		};
		const hooks = hooksWith({ server });
		const left = fakeEvent('/left');
		const right = fakeEvent('/right');
		const leftError = new Error('left');
		const rightError = new Error('right');
		await hooks.handle({ event: left, resolve: resolveOk as never });
		await hooks.handle({ event: right, resolve: resolveOk as never });
		await hooks.handleError({
			error: leftError,
			event: left,
			status: 500,
			message: 'Internal Error',
		});
		await hooks.handleError({
			error: rightError,
			event: right,
			status: 500,
			message: 'Internal Error',
		});
		expect(associated).toEqual([
			{ route: '/left', error: leftError },
			{ route: '/right', error: rightError },
		]);
	});

	test('a cloned handleError event does not pick another scope for a reused Request', async () => {
		const associated: Array<{ route: string; error: unknown }> = [];
		const captured: unknown[] = [];
		const request = new Request('http://localhost/shared');
		const left = { request, route: { id: '/left' } } as RequestEvent;
		const right = { request, route: { id: '/right' } } as RequestEvent;
		const server: ServerRuntime = {
			start: () => {},
			createRequestScope: (requestContext) => {
				const route = requestContext.route ?? '';
				return {
					run: (callback) => callback(),
					observeError: (error) => {
						associated.push({ route, error });
						return unusedErrorObservation();
					},
					finish: () => {},
				};
			},
			captureException: (error) => {
				captured.push(error);
			},
			flush: async () => {},
			close: async () => {},
		};
		const hooks = hooksWith({ server });
		await hooks.handle({ event: left, resolve: resolveOk as never });
		await hooks.handle({ event: right, resolve: resolveOk as never });
		const boom = new Error('cloned-left');
		await hooks.handleError({
			error: boom,
			event: { ...left, tracing: { enabled: false } } as RequestEvent,
			status: 500,
			message: 'Internal Error',
		});
		expect(associated).toEqual([]);
		expect(captured).toEqual([boom]);
	});

	test('does not clone or consume a streaming response', async () => {
		const encoder = new TextEncoder();
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode('chunk'));
				controller.close();
			},
		});
		const response = new Response(stream, { status: 200 });
		const hooks = hooksWith({
			handle: () => response,
		});
		const result = await hooks.handle({
			event: fakeEvent('/stream'),
			resolve: resolveOk as never,
		});
		expect(result).toBe(response);
		expect(result.bodyUsed).toBe(false);
		expect(await result.text()).toBe('chunk');
	});

	const captureServer = () => {
		let capture: boolean | undefined;
		const server: ServerRuntime = {
			start: (context) => {
				capture = context.capture;
			},
			createRequestScope: () => ({
				run: (callback) => callback(),
				observeError: () => unusedErrorObservation(),
				finish: () => {},
			}),
			captureException: () => {},
			flush: async () => {},
			close: async () => {},
		};
		return {
			server,
			started: () => capture,
		};
	};

	test('building skips production capture', async () => {
		const { server, started } = captureServer();
		hooksWith({ server, building: true });
		expect(started()).toBe(false);
	});

	test('unknown lifecycle phase fails closed', () => {
		const { server, started } = captureServer();
		hooksWith({ server });
		expect(started()).toBe(false);
	});

	test('known runtime execution may activate capture', () => {
		const { server, started } = captureServer();
		hooksWith({ server, building: false });
		expect(started()).toBe(true);
	});

	test('capture option overrides building', () => {
		const forcedOn = captureServer();
		hooksWith({ server: forcedOn.server, building: true, capture: true });
		expect(forcedOn.started()).toBe(true);
		const forcedOff = captureServer();
		hooksWith({ server: forcedOff.server, building: false, capture: false });
		expect(forcedOff.started()).toBe(false);
	});

	const lifecycleServer = (log: string[]): ServerRuntime => ({
		start: () => {},
		createRequestScope: () => ({
			run: (callback) => callback(),
			observeError: () => {
				log.push('observe');
				return unusedErrorObservation();
			},
			finish: (metadata) => {
				log.push(`finish:${metadata?.status ?? 'none'}`);
			},
		}),
		captureException: () => {},
		flush: async () => {},
		close: async () => {},
	});

	const thenableOf = <T>(
		observe: () => void,
		settle: (resolve: (value: T) => void, reject: (error: unknown) => void) => void,
	) => ({
		// biome-ignore lint/suspicious/noThenProperty: the suite is proving thenable handle semantics
		then(onFulfilled?: (value: T) => unknown, onRejected?: (error: unknown) => unknown) {
			observe();
			return new Promise<T>(settle).then(onFulfilled, onRejected);
		},
	});

	test('awaits a native Promise before finishing the request scope', async () => {
		const log: string[] = [];
		const response = new Response('ok', { status: 201 });
		const hooks = hooksWith({
			server: lifecycleServer(log),
			handle: () => {
				log.push('handle');
				return Promise.resolve(response);
			},
		});
		expect(await hooks.handle({ event: fakeEvent('/promise'), resolve: resolveOk as never })).toBe(
			response,
		);
		expect(log).toEqual(['handle', 'finish:201']);
	});

	test('awaits a custom thenable before finishing the request scope', async () => {
		const log: string[] = [];
		const response = new Response('ok', { status: 202 });
		const hooks = hooksWith({
			server: lifecycleServer(log),
			handle: (() =>
				thenableOf(
					() => {
						log.push('then');
					},
					(resolve) => {
						resolve(response);
					},
				)) as never,
		});
		expect(await hooks.handle({ event: fakeEvent('/thenable'), resolve: resolveOk as never })).toBe(
			response,
		);
		expect(log).toEqual(['then', 'finish:202']);
	});

	test('finishes a synchronous Response after the user handle returns', async () => {
		const log: string[] = [];
		const response = new Response('ok', { status: 200 });
		const hooks = hooksWith({
			server: lifecycleServer(log),
			handle: () => {
				log.push('handle');
				return response;
			},
		});
		expect(await hooks.handle({ event: fakeEvent('/sync'), resolve: resolveOk as never })).toBe(
			response,
		);
		expect(log).toEqual(['handle', 'finish:200']);
	});

	test('associates a rejected thenable after then() runs', async () => {
		const log: string[] = [];
		const boom = new TypeError('thenable boom');
		const hooks = hooksWith({
			server: lifecycleServer(log),
			handle: (() =>
				thenableOf(
					() => {
						log.push('then');
					},
					(_resolve, reject) => {
						reject(boom);
					},
				)) as never,
		});
		try {
			await hooks.handle({ event: fakeEvent('/reject'), resolve: resolveOk as never });
			throw new Error('expected throw');
		} catch (error) {
			expect(error).toBe(boom);
		}
		expect(log).toEqual(['then', 'observe', 'finish:none']);
	});

	test('await calls an observable then() once', async () => {
		let thenCalls = 0;
		const response = new Response('ok', { status: 204 });
		const hooks = hooksWith({
			server: lifecycleServer([]),
			handle: (() =>
				thenableOf(
					() => {
						thenCalls += 1;
					},
					(resolve) => {
						resolve(response);
					},
				)) as never,
		});
		expect(await hooks.handle({ event: fakeEvent('/once'), resolve: resolveOk as never })).toBe(
			response,
		);
		expect(thenCalls).toBe(1);
	});

	test('user init runs exactly once', async () => {
		let inits = 0;
		const hooks = hooksWith({
			init: () => {
				inits += 1;
			},
		});
		await hooks.init();
		expect(inits).toBe(1);
	});
});
