import { describe, expect, test } from 'bun:test';
import { announceDeploy, scheduleAnnounceDeploy } from '../../src/announce-deploy/announce-deploy';
import type { TransportFetch } from '../../src/transport/transport-types';

const DEPLOY_URL = 'http://localhost:3000/deploy';

describe('announceDeploy', () => {
	test('POSTs { release, environment } with bearer auth', async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		const fetch: TransportFetch = async (input, init) => {
			calls.push({ url: String(input), init });
			return Response.json({ ok: true });
		};

		const result = await announceDeploy({
			deployUrl: DEPLOY_URL,
			projectApiKey: 'test-key',
			release: 'abc123',
			environment: 'production',
			fetch,
		});

		expect(result).toBe('ok');
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(DEPLOY_URL);
		expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer test-key');
		expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
			release: 'abc123',
			environment: 'production',
		});
		expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
	});

	test('skips when environment is missing, null, or blank', async () => {
		let called = 0;
		const fetch: TransportFetch = async () => {
			called += 1;
			return Response.json({ ok: true });
		};

		for (const environment of [undefined, null, '', '   ']) {
			expect(
				await announceDeploy({
					deployUrl: DEPLOY_URL,
					projectApiKey: 'k',
					environment,
					release: 'abcdef0',
					fetch,
				}),
			).toBe('skipped');
		}
		expect(called).toBe(0);
	});

	test('does not reject when options accessors throw', async () => {
		const options = {
			deployUrl: DEPLOY_URL,
			projectApiKey: 'k',
			release: 'abcdef0',
			get environment(): string {
				throw new Error('hostile environment');
			},
			fetch: async () => Response.json({ ok: true }),
		};
		await expect(announceDeploy(options)).resolves.toBe('failed');
	});

	test('skips when disabled or the environment is blank', async () => {
		let called = 0;
		const fetch: TransportFetch = async () => {
			called += 1;
			return Response.json({ ok: true });
		};

		expect(
			await announceDeploy({
				deployUrl: DEPLOY_URL,
				projectApiKey: 'k',
				environment: 'production',
				release: 'abcdef0',
				enabled: false,
				fetch,
			}),
		).toBe('skipped');
		expect(
			await announceDeploy({
				deployUrl: DEPLOY_URL,
				projectApiKey: 'k',
				environment: 'production',
				release: '   ',
				fetch,
			}),
		).toBe('ok');
		expect(
			await announceDeploy({
				deployUrl: DEPLOY_URL,
				projectApiKey: 'k',
				environment: '  ',
				release: 'abcdef0',
				fetch,
			}),
		).toBe('skipped');
		expect(called).toBe(1);
	});

	test('aborts a hanging deploy announce instead of waiting for the socket', async () => {
		const hanging: TransportFetch = async (_input, init) => {
			const signal = init?.signal;
			if (!signal) throw new Error('missing abort signal');
			await new Promise<void>((_resolve, reject) => {
				const tick = () => {
					if (signal.aborted) {
						reject(new DOMException('aborted', 'AbortError'));
						return;
					}
					setTimeout(tick, 25);
				};
				tick();
			});
			return Response.json({ ok: true });
		};
		const start = performance.now();
		expect(
			await announceDeploy({
				deployUrl: DEPLOY_URL,
				projectApiKey: 'k',
				release: 'abc',
				environment: 'production',
				fetch: hanging,
			}),
		).toBe('failed');
		expect(performance.now() - start).toBeLessThan(6_500);
	}, 15_000);

	test('default fetch to an unroutable address fails within the budget', async () => {
		const start = performance.now();
		expect(
			await announceDeploy({
				deployUrl: 'http://10.255.255.1:81/deploy',
				projectApiKey: 'k',
				release: 'abc',
				environment: 'production',
			}),
		).toBe('failed');
		expect(performance.now() - start).toBeLessThan(6_500);
	}, 15_000);

	test('returns failed on network error without throwing', async () => {
		const fetch: TransportFetch = async () => {
			throw new Error('offline');
		};

		expect(
			announceDeploy({
				deployUrl: DEPLOY_URL,
				projectApiKey: 'k',
				release: 'abc',
				environment: 'production',
				fetch,
			}),
		).resolves.toBe('failed');
	});

	test('returns failed on non-OK response', async () => {
		const fetch: TransportFetch = async () => new Response('nope', { status: 401 });
		expect(
			announceDeploy({
				deployUrl: DEPLOY_URL,
				projectApiKey: 'bad',
				release: 'abc',
				environment: 'production',
				fetch,
			}),
		).resolves.toBe('failed');
	});

	test('retries a failed announce until it succeeds', async () => {
		let calls = 0;
		const fetch: TransportFetch = async () => {
			calls += 1;
			if (calls === 1) return new Response('down', { status: 502 });
			return Response.json({ ok: true });
		};

		scheduleAnnounceDeploy({
			deployUrl: DEPLOY_URL,
			projectApiKey: 'k',
			release: 'abc',
			environment: 'production',
			fetch,
		});

		await Bun.sleep(50);
		expect(calls).toBe(1);
		await Bun.sleep(3_200);
		expect(calls).toBe(2);
	}, 10_000);

	test('does not retry a skipped announce', async () => {
		let calls = 0;
		const fetch: TransportFetch = async () => {
			calls += 1;
			return Response.json({ ok: true });
		};

		scheduleAnnounceDeploy({
			deployUrl: DEPLOY_URL,
			projectApiKey: 'k',
			release: 'abc',
			environment: '',
			fetch,
		});

		await Bun.sleep(50);
		expect(calls).toBe(0);
	});
});
