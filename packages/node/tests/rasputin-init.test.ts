import { afterEach, describe, expect, test } from 'bun:test';
import { RasputinInit, type RasputinNodeClient } from '../src/rasputin-init';

const LOCAL_API = 'http://127.0.0.1:1';

const listenerSnapshot = () => ({
	unhandledRejection: process.listenerCount('unhandledRejection'),
	uncaughtException: process.listenerCount('uncaughtException'),
	SIGINT: process.listenerCount('SIGINT'),
	SIGTERM: process.listenerCount('SIGTERM'),
	beforeExit: process.listenerCount('beforeExit'),
});

const inertOptions = {
	projectApiKey: 'rp_test',
	environment: 'local',
	release: 'abcdef0',
	apiUrl: LOCAL_API,
	moduleUrl: import.meta.url,
	logSuccess: false,
} as const;

describe('RasputinInit inert enablement', () => {
	const clients: RasputinNodeClient[] = [];

	afterEach(async () => {
		while (clients.length) {
			await clients.pop()?.close();
		}
	});

	const cases: Array<{ name: string; options: Parameters<typeof RasputinInit>[0] }> = [
		{ name: 'empty DSN', options: { ...inertOptions, dsn: '' } },
		{ name: 'whitespace DSN', options: { ...inertOptions, dsn: '   ' } },
		{
			name: 'empty project API key',
			options: {
				...inertOptions,
				dsn: 'http://rdn_test@localhost/proj_test',
				projectApiKey: '',
			},
		},
		{
			name: 'empty release',
			options: { ...inertOptions, dsn: 'http://rdn_test@localhost/proj_test', release: '' },
		},
		{
			name: 'whitespace release',
			options: { ...inertOptions, dsn: 'http://rdn_test@localhost/proj_test', release: '   ' },
		},
		{
			name: 'enabled: false',
			options: {
				...inertOptions,
				dsn: 'http://rdn_test@localhost/proj_test',
				enabled: false,
			},
		},
	];

	for (const { name, options } of cases) {
		test(`${name} installs no process listeners and sends no traffic`, async () => {
			const before = listenerSnapshot();
			const client = RasputinInit(options);
			clients.push(client);

			expect(listenerSnapshot()).toEqual(before);
			expect(client.getStats().transport.sendAttempts).toBe(0);
			expect(client.getStats().transport.enqueued).toBe(0);
			expect(client.getStats().recorder.functionCallsObserved).toBe(0);
			expect(client.getStats().recorder.activeExecutions).toBe(0);

			let ran = 0;
			const scope = client.execution.createScope({ kind: 'custom', name: 'inert' });
			const result = scope.run(() => {
				ran += 1;
				return 7;
			});
			scope.finish();
			expect(result).toBe(7);
			expect(ran).toBe(1);

			client.captureException(new Error('should-not-send'));
			await client.flush(200);
			expect(client.getStats().transport.sendAttempts).toBe(0);
			expect(client.getStats().transport.enqueued).toBe(0);
			expect(client.getStats().recorder.functionCallsObserved).toBe(0);
			expect(listenerSnapshot()).toEqual(before);
		});
	}

	test('a valid DSN installs process listeners that close() removes', async () => {
		const before = listenerSnapshot();
		const client = RasputinInit({
			...inertOptions,
			dsn: 'http://rdn_test@localhost/proj_test',
			installTransportSignalHandlers: true,
		});
		clients.push(client);
		expect(process.listenerCount('uncaughtException')).toBeGreaterThan(before.uncaughtException);
		expect(process.listenerCount('SIGTERM')).toBeGreaterThan(before.SIGTERM);
		await client.close();
		expect(listenerSnapshot()).toEqual(before);
	});
});
