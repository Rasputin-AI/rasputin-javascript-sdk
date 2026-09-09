import { afterEach, describe, expect, test } from 'bun:test';
import { RasputinInit, type RasputinNodeClient } from './rasputin-init';

const LOCAL_API = 'http://127.0.0.1:1';

const listenerSnapshot = () => ({
	unhandledRejection: process.listenerCount('unhandledRejection'),
	uncaughtException: process.listenerCount('uncaughtException'),
	SIGINT: process.listenerCount('SIGINT'),
	SIGTERM: process.listenerCount('SIGTERM'),
	beforeExit: process.listenerCount('beforeExit'),
});

const inertOptions = {
	environment: 'test',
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
		{ name: 'empty API key', options: { ...inertOptions, projectApiKey: '' } },
		{ name: 'whitespace API key', options: { ...inertOptions, projectApiKey: '   ' } },
		{ name: 'empty release', options: { ...inertOptions, projectApiKey: 'test-key', release: '' } },
		{
			name: 'whitespace release',
			options: { ...inertOptions, projectApiKey: 'test-key', release: '   ' },
		},
		{
			name: 'enabled: false',
			options: { ...inertOptions, projectApiKey: 'test-key', enabled: false },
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

	test('a valid key installs process listeners that close() removes', async () => {
		const before = listenerSnapshot();
		const client = RasputinInit({
			...inertOptions,
			projectApiKey: 'test-key',
			installTransportSignalHandlers: true,
		});
		clients.push(client);
		expect(process.listenerCount('uncaughtException')).toBeGreaterThan(before.uncaughtException);
		expect(process.listenerCount('SIGTERM')).toBeGreaterThan(before.SIGTERM);
		await client.close();
		expect(listenerSnapshot()).toEqual(before);
	});
});
