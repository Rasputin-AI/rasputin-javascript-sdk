import { afterEach, describe, expect, test } from 'bun:test';
import { RasputinInit as NodeInit } from '@rasputin-ai/node';
import { RasputinInit } from '../src/rasputin-init';

const LOCAL_API = 'http://127.0.0.1:1';

const listenerSnapshot = () => ({
	unhandledRejection: process.listenerCount('unhandledRejection'),
	uncaughtException: process.listenerCount('uncaughtException'),
	SIGINT: process.listenerCount('SIGINT'),
	SIGTERM: process.listenerCount('SIGTERM'),
	beforeExit: process.listenerCount('beforeExit'),
});

const validOptions = {
	dsn: 'http://rdn_test@localhost/proj_test',
	projectApiKey: 'rp_test',
	environment: 'local',
	release: 'abcdef0',
	apiUrl: LOCAL_API,
	moduleUrl: import.meta.url,
	logSuccess: false,
} as const;

describe('Elysia RasputinInit process-handler idempotency', () => {
	const clients: Array<{ close: () => Promise<void> }> = [];

	afterEach(async () => {
		while (clients.length) {
			await clients.pop()?.close();
		}
	});

	test('Elysia init twice installs one uncaughtException listener', async () => {
		const before = listenerSnapshot();
		const first = RasputinInit(validOptions);
		const second = RasputinInit(validOptions);
		clients.push(first.client, second.client);
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM + 1);
		await first.client.close();
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		await second.client.close();
		expect(listenerSnapshot()).toEqual(before);
	});

	test('Node + Elysia init share one process listener set', async () => {
		const before = listenerSnapshot();
		const node = NodeInit(validOptions);
		const elysia = RasputinInit(validOptions);
		clients.push(node, elysia.client);
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM + 1);
		await node.close();
		await elysia.client.close();
		expect(listenerSnapshot()).toEqual(before);
	});
});
