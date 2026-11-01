import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as announceDeployModule from '../../src/announce-deploy/announce-deploy';
import { createClient, resetSourceMapWarnings } from '../../src/create-client/create-client';
import type {
	CreateClientHooks,
	RasputinOptions,
} from '../../src/create-client/create-client-types';
import { runtimeStateUnavailable } from '../../src/create-client/error-observation';
import { DEFAULT_API_URL } from '../../src/create-client/resolve-endpoint-urls';
import { repoRootFrom } from '../../src/repo-root/repo-root-from';
import { resetRepoRootSetupWarnings } from '../../src/repo-root/warn-repo-root-setup';
import type { TransportFetch } from '../../src/transport/transport-types';

const LOCAL_API = 'http://localhost:3000';
const INGEST_URL = `${LOCAL_API}/ingest`;

type Captured = { url: string; body: unknown; authorization: string | null };

const recordingFetch = (): { fetch: TransportFetch; received: Captured[] } => {
	const received: Captured[] = [];
	const fetch: TransportFetch = async (input, init) => {
		received.push({
			url: String(input),
			body: init?.body ? JSON.parse(String(init.body)) : null,
			authorization: new Headers(init?.headers).get('authorization'),
		});
		return Response.json({ ok: true });
	};
	return { fetch, received };
};

describe('createClient', () => {
	const clients: ReturnType<typeof createClient>[] = [];

	afterEach(async () => {
		resetRepoRootSetupWarnings();
		while (clients.length) {
			await clients.pop()?.close();
		}
	});

	type ClientOverrides = {
		dsn?: string;
		projectApiKey?: string;
		environment?: RasputinOptions['environment'];
		release?: string;
		enabled?: boolean;
		apiUrl?: string;
		repoRoot?: string;
		moduleUrl?: string;
		scrubPII?: boolean;
	};

	const clientOptions = (overrides: ClientOverrides = {}): RasputinOptions => {
		const shared = {
			dsn: 'dsn' in overrides ? (overrides.dsn ?? '') : 'http://rdn_test@localhost/proj_test',
			projectApiKey: 'projectApiKey' in overrides ? (overrides.projectApiKey ?? '') : 'rp_test',
			environment: overrides.environment ?? 'local',
			release: overrides.release ?? 'abcdef0',
			...('apiUrl' in overrides ? { apiUrl: overrides.apiUrl } : { apiUrl: LOCAL_API }),
			...('enabled' in overrides ? { enabled: overrides.enabled } : {}),
			...('scrubPII' in overrides ? { scrubPII: overrides.scrubPII } : {}),
		};

		if (overrides.repoRoot) {
			return {
				...shared,
				repoRoot: overrides.repoRoot,
				...(overrides.moduleUrl ? { moduleUrl: overrides.moduleUrl } : {}),
			};
		}

		return {
			...shared,
			moduleUrl: overrides.moduleUrl ?? import.meta.url,
		};
	};

	const client = (overrides: ClientOverrides = {}, hooks: CreateClientHooks = {}) => {
		const created = createClient(clientOptions(overrides), {
			announceDeploy: false,
			installTransportSignalHandlers: false,
			...hooks,
		});
		clients.push(created);
		return created;
	};

	test('does not match process.env secrets inside the ingest message', async () => {
		const secret = 'rp_env_secret_value_a8f3c1e2';
		const previous = process.env.API_SECRET;
		process.env.API_SECRET = secret;
		try {
			const { fetch, received } = recordingFetch();
			const rasputin = client({}, { fetch });
			const error = new TypeError(`connect failed: ${secret}`);
			rasputin.captureException(error);
			await rasputin.flush(5_000);

			const ingest = received.find((item) => item.url === INGEST_URL);
			const body = ingest?.body as { events: { message: string }[] };
			expect(body.events[0]?.message).toContain(secret);
		} finally {
			if (previous === undefined) delete process.env.API_SECRET;
			else process.env.API_SECRET = previous;
		}
	});

	test('POSTs redact_keys on events and summary retries', async () => {
		const { fetch, received } = recordingFetch();
		const rasputin = client({}, { fetch, redactKeys: ['customerEmail', 'ssn'] });
		rasputin.captureException(new TypeError('boom'));
		await rasputin.flush(5_000);

		const ingest = received.find((item) => item.url === INGEST_URL);
		expect(ingest?.body).toMatchObject({
			redact_keys: ['customerEmail', 'ssn'],
		});
	});

	test('captureException enqueues an event that flush POSTs to ingest', async () => {
		const { fetch, received } = recordingFetch();
		const rasputin = client({}, { fetch });

		rasputin.captureException(new TypeError('boom'));
		await rasputin.flush(5_000);

		const ingest = received.find((item) => item.url === INGEST_URL);
		expect(ingest).toBeDefined();
		const body = ingest?.body as { events: { type: string; message: string }[] };
		expect(body.events).toHaveLength(1);
		expect(body.events[0]).toMatchObject({ type: 'TypeError', message: 'boom' });
		expect(ingest?.authorization).toBe('Bearer rdn_test');
	});

	test('does not materialize runtime state for a suppressed repeat', async () => {
		const { fetch, received } = recordingFetch();
		let materializations = 0;
		const observation = Object.freeze(Object.create(null));
		const rasputin = client(
			{},
			{
				fetch,
				resolveObservation: () => {
					materializations += 1;
					return undefined;
				},
			},
		);
		const err = new TypeError('burst-materialize');
		for (let i = 0; i < 6; i++) rasputin.captureException(err, { observation });
		await rasputin.flush(5_000);
		const ingest = received.find((item) => item.url === INGEST_URL);
		const body = ingest?.body as { events: unknown[]; summaries: { count: number }[] };
		expect(body.events).toHaveLength(5);
		expect(body.summaries).toHaveLength(1);
		expect(materializations).toBe(5);
	});

	test('bare captureException does not search for runtime evidence', async () => {
		const { fetch, received } = recordingFetch();
		let materializations = 0;
		const rasputin = client(
			{},
			{
				fetch,
				resolveObservation: () => {
					materializations += 1;
					return {
						version: 4 as const,
						captureProfile: {
							source: 'scope-only' as const,
							functionBoundaries: 'none' as const,
							functionValues: 'none' as const,
							timings: 'none' as const,
						},
						executionId: 'should-not-attach',
						startedAt: '2026-08-25T10:00:00.000Z',
						durationMs: 1,
						execution: { kind: 'custom' as const },
						functions: [],
						events: [],
					};
				},
			},
		);
		rasputin.captureException(new Error('bare'));
		await rasputin.flush(5_000);
		const ingest = received.find((item) => item.url === INGEST_URL);
		const body = ingest?.body as { events: { runtime_state?: unknown }[] };
		expect(materializations).toBe(0);
		expect(body.events[0]?.runtime_state).toBeUndefined();
	});

	test('explicit unavailable runtime state is terminal', async () => {
		const { fetch, received } = recordingFetch();
		let materializations = 0;
		const observation = Object.freeze(Object.create(null));
		const rasputin = client(
			{},
			{
				fetch,
				resolveObservation: () => {
					materializations += 1;
					return {
						version: 4 as const,
						captureProfile: {
							source: 'scope-only' as const,
							functionBoundaries: 'none' as const,
							functionValues: 'none' as const,
							timings: 'none' as const,
						},
						executionId: 'should-not-attach',
						startedAt: '2026-08-25T10:00:00.000Z',
						durationMs: 1,
						execution: { kind: 'custom' as const },
						functions: [],
						events: [],
					};
				},
			},
		);
		rasputin.captureException(new Error('no-evidence'), {
			observation,
			runtimeState: runtimeStateUnavailable,
		});
		await rasputin.flush(5_000);
		const ingest = received.find((item) => item.url === INGEST_URL);
		const body = ingest?.body as { events: { runtime_state?: unknown }[] };
		expect(materializations).toBe(0);
		expect(body.events[0]?.runtime_state).toBeUndefined();
	});

	test('sends runtime state atomically with its error occurrence', async () => {
		const { fetch, received } = recordingFetch();
		const rasputin = client({}, { fetch });
		const runtimeState = {
			version: 4 as const,
			captureProfile: {
				source: 'scope-only' as const,
				functionBoundaries: 'none' as const,
				functionValues: 'none' as const,
				timings: 'none' as const,
			},
			executionId: 'exec-atomic',
			startedAt: '2026-08-25T10:00:00.000Z',
			durationMs: 7,
			execution: { kind: 'custom' as const, name: 'import' },
			functions: [],
			events: [],
		};

		rasputin.captureException(new Error('import failed'), { runtimeState });
		await rasputin.flush(5_000);

		const ingest = received.find((item) => item.url === INGEST_URL);
		const body = ingest?.body as { events: { message: string; runtime_state?: unknown }[] };
		expect(body.events).toHaveLength(1);
		expect(body.events[0]).toEqual(
			expect.objectContaining({ message: 'import failed', runtime_state: runtimeState }),
		);
	});

	test('suppressed summaries share flush-time stack_frames with the exemplar', async () => {
		const { fetch, received } = recordingFetch();
		const rasputin = client({}, { fetch });
		const err = new TypeError('burst');

		for (let i = 0; i < 6; i++) rasputin.captureException(err);
		await rasputin.flush(5_000);

		const ingest = received.find((item) => item.url === INGEST_URL);
		const body = ingest?.body as {
			events: { type: string; stack_frames: unknown[] }[];
			summaries: { count: number; stack_frames: unknown[] }[];
		};
		expect(body.events).toHaveLength(5);
		expect(body.summaries).toHaveLength(1);
		expect(body.summaries[0]?.count).toBe(1);
		expect(body.summaries[0]?.stack_frames).toEqual(body.events[0]?.stack_frames);
	});

	test('POSTs scrub_pii false by default and true when opted in', async () => {
		const defaultClient = recordingFetch();
		const clientWithDefault = client({}, { fetch: defaultClient.fetch });
		clientWithDefault.captureException(new Error('pii off'));
		await clientWithDefault.flush(5_000);
		expect(defaultClient.received[0]?.body).toMatchObject({ scrub_pii: false });

		const enabled = recordingFetch();
		const enabledClient = client({ scrubPII: true }, { fetch: enabled.fetch });
		enabledClient.captureException(new Error('pii on'));
		await enabledClient.flush(5_000);
		expect(enabled.received[0]?.body).toMatchObject({ scrub_pii: true });
	});

	test('does not send when release is missing or not a git SHA', async () => {
		for (const release of ['', '   ', 'v1.2.3']) {
			const { fetch, received } = recordingFetch();
			const rasputin = client({ release }, { fetch });
			rasputin.captureException(new Error('nope'));
			await rasputin.flush(5_000);
			expect(received).toHaveLength(0);
		}
	});

	test('disabled client does not send', async () => {
		const { fetch, received } = recordingFetch();
		const rasputin = client({ enabled: false }, { fetch });
		rasputin.captureException(new Error('nope'));
		await rasputin.flush();
		expect(received).toHaveLength(0);
	});

	test('empty and whitespace DSNs do not send or announce', async () => {
		for (const dsn of ['', '   ', 'rp_secret']) {
			const { fetch, received } = recordingFetch();
			const rasputin = client({ dsn, projectApiKey: 'rp_test' }, { fetch, announceDeploy: true });
			rasputin.captureException(new Error('nope'));
			await rasputin.flush(5_000);
			await Bun.sleep(20);
			expect(received).toHaveLength(0);
		}
	});

	test('empty and whitespace project API keys do not send or announce', async () => {
		for (const projectApiKey of ['', '   ']) {
			const { fetch, received } = recordingFetch();
			const rasputin = client({ projectApiKey }, { fetch, announceDeploy: true });
			rasputin.captureException(new Error('nope'));
			await rasputin.flush(5_000);
			await Bun.sleep(20);
			expect(received).toHaveLength(0);
		}
	});

	test('empty and whitespace releases do not send or announce', async () => {
		for (const release of ['', '   ']) {
			const { fetch, received } = recordingFetch();
			const rasputin = client({ release }, { fetch, announceDeploy: true });
			rasputin.captureException(new Error('nope'));
			await rasputin.flush(5_000);
			await Bun.sleep(20);
			expect(received).toHaveLength(0);
		}
	});

	test('captureException never throws on bad input', () => {
		const rasputin = client({}, { fetch: recordingFetch().fetch });
		expect(() => rasputin.captureException(undefined)).not.toThrow();
		expect(() => rasputin.captureException('string throw')).not.toThrow();
	});

	test('announces deploy on init when enabled', async () => {
		const { fetch, received } = recordingFetch();
		client({ release: 'aaaaaaa', projectApiKey: 'rp_test' }, { fetch, announceDeploy: true });
		await Bun.sleep(20);
		const deploy = received.find((item) => item.url.endsWith('/deploy'));
		expect(deploy).toBeDefined();
		expect(deploy?.authorization).toBe('Bearer rp_test');
	});

	test('does not send the privileged project API key to ingest', async () => {
		const { fetch, received } = recordingFetch();
		const rasputin = client({ projectApiKey: 'rp_test' }, { fetch });
		rasputin.captureException(new Error('boom'));
		await rasputin.flush(5_000);
		const ingest = received.find((item) => item.url === INGEST_URL);
		expect(ingest?.authorization).toBe('Bearer rdn_test');
		expect(received.some((item) => item.authorization === 'Bearer rp_test')).toBe(false);
	});

	test('missing or invalid environment leaves the client inert', async () => {
		for (const environment of [undefined, null, '', '   ', 'development', 'test']) {
			const { fetch, received } = recordingFetch();
			const options = clientOptions();
			Object.assign(options, { environment });
			const created = createClient(options, {
				fetch,
				announceDeploy: true,
				installTransportSignalHandlers: false,
			});
			clients.push(created);
			created.captureException(new Error('boom'));
			await created.flush(5_000);
			await Bun.sleep(20);
			expect(received).toHaveLength(0);
		}
	});

	test('unexpected announceDeploy rejection does not become unhandled', async () => {
		const announce = spyOn(announceDeployModule, 'announceDeploy').mockImplementation(() =>
			Promise.reject(new Error('unexpected announce failure')),
		);
		try {
			const { fetch } = recordingFetch();
			expect(() =>
				client({ environment: 'local', projectApiKey: 'rp_test' }, { fetch, announceDeploy: true }),
			).not.toThrow();
			await Bun.sleep(30);
			expect(announce).toHaveBeenCalled();
		} finally {
			announce.mockRestore();
		}
	});

	test('defaults to the production API origin', async () => {
		const { fetch, received } = recordingFetch();
		client(
			{
				apiUrl: undefined,
				dsn: 'https://rdn_test@api.rasputinai.dev/proj_test',
				projectApiKey: 'rp_test',
			},
			{ fetch, announceDeploy: true },
		);
		await Bun.sleep(20);
		expect(received.some((item) => item.url.startsWith(DEFAULT_API_URL))).toBe(true);
	});

	test('warns once when generated frames have no source map', async () => {
		resetSourceMapWarnings();
		const warns: string[] = [];
		const warnSpy = spyOn(console, 'warn').mockImplementation((message: string) => {
			warns.push(String(message));
		});

		const err = new Error('no-map');
		err.stack = 'Error: no-map\n    at throwProbe (file:///tmp/dist/index.js:2:8)';

		try {
			const { fetch } = recordingFetch();
			const rasputin = client({}, { fetch });
			rasputin.captureException(err);
			rasputin.captureException(err);
			await rasputin.flush(5_000);
			expect(warns.filter((line) => line.includes('source map'))).toHaveLength(1);
		} finally {
			warnSpy.mockRestore();
		}
	});

	test('flush to unreachable API does not throw', () => {
		const rasputin = client({ apiUrl: 'http://127.0.0.1:1' }, { announceDeploy: false });
		expect(() => rasputin.captureException(new Error('probe'))).not.toThrow();
		expect(rasputin.flush(500)).resolves.toBeUndefined();
	});

	test('sends when only repoRoot is set', async () => {
		const { fetch, received } = recordingFetch();
		const rasputin = client({ repoRoot: repoRootFrom(import.meta.url) }, { fetch });
		rasputin.captureException(new TypeError('boom'));
		await rasputin.flush(5_000);
		expect(received.some((item) => item.url === INGEST_URL)).toBe(true);
	});

	test('captures without filesystem root hints', async () => {
		resetRepoRootSetupWarnings();
		const warns: string[] = [];
		const warnSpy = spyOn(console, 'warn').mockImplementation((message: string) => {
			warns.push(String(message));
		});
		const { fetch, received } = recordingFetch();

		try {
			const rasputin = client({ moduleUrl: '   ' }, { fetch });
			rasputin.captureException(new Error('nope'));
			await rasputin.flush(5_000);
			expect(received.some((item) => item.url === INGEST_URL)).toBe(true);
			expect(warns.some((line) => line.includes("we don't know where your project is"))).toBe(
				false,
			);
		} finally {
			warnSpy.mockRestore();
		}
	});

	test('warns when repoRoot looks like build output', () => {
		resetRepoRootSetupWarnings();
		const warns: string[] = [];
		const warnSpy = spyOn(console, 'warn').mockImplementation((message: string) => {
			warns.push(String(message));
		});

		try {
			client({ repoRoot: '/app/dist' }, { fetch: recordingFetch().fetch });
			expect(warns.some((line) => line.includes('looks like a build folder'))).toBe(true);
		} finally {
			warnSpy.mockRestore();
		}
	});
});
