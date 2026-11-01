import { afterEach, describe, expect, test } from 'bun:test';
import { RasputinInit } from '../src/rasputin-init';

const LOCAL_API = 'http://127.0.0.1:1';

const listenerSnapshot = () => ({
	unhandledRejection: process.listenerCount('unhandledRejection'),
	uncaughtException: process.listenerCount('uncaughtException'),
	SIGINT: process.listenerCount('SIGINT'),
	SIGTERM: process.listenerCount('SIGTERM'),
	beforeExit: process.listenerCount('beforeExit'),
});

const removeProcessListener = process.off.bind(process) as unknown as (
	event: string | symbol,
	listener: (...args: never[]) => void,
) => void;

const validOptions = {
	dsn: 'http://rdn_test@localhost/proj_test',
	projectApiKey: 'rp_test',
	environment: 'local',
	release: 'abcdef0',
	apiUrl: LOCAL_API,
	moduleUrl: import.meta.url,
	logSuccess: false,
} as const;

describe('RasputinInit process-handler idempotency', () => {
	const clients: Array<{ close: () => Promise<void> }> = [];

	afterEach(async () => {
		while (clients.length) {
			await clients.pop()?.close();
		}
	});

	test('Node init twice installs one uncaughtException listener', async () => {
		const before = listenerSnapshot();
		const first = RasputinInit(validOptions);
		const second = RasputinInit(validOptions);
		clients.push(first, second);
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM + 1);
		await first.close();
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		await second.close();
		expect(listenerSnapshot()).toEqual(before);
	});

	test('valid init followed by inert init keeps the first installation', async () => {
		const before = listenerSnapshot();
		const valid = RasputinInit(validOptions);
		const inert = RasputinInit({ ...validOptions, dsn: '' });
		clients.push(valid, inert);
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM + 1);
		await inert.close();
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		await valid.close();
		expect(listenerSnapshot()).toEqual(before);
	});

	test('inert init followed by valid init installs handlers once', async () => {
		const before = listenerSnapshot();
		const inert = RasputinInit({ ...validOptions, release: '' });
		expect(listenerSnapshot()).toEqual(before);
		const valid = RasputinInit(validOptions);
		clients.push(inert, valid);
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		await valid.close();
		expect(listenerSnapshot()).toEqual(before);
	});

	test('install, close, and install again restores a single listener set', async () => {
		const before = listenerSnapshot();
		const first = RasputinInit(validOptions);
		clients.push(first);
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		await first.close();
		expect(listenerSnapshot()).toEqual(before);
		const second = RasputinInit(validOptions);
		clients.push(second);
		expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		await second.close();
		expect(listenerSnapshot()).toEqual(before);
	});

	test('application uncaughtException listener plus multiple inits is not treated as Rasputin recovery', async () => {
		const before = listenerSnapshot();
		const host = () => {};
		process.on('uncaughtException', host);
		try {
			const first = RasputinInit(validOptions);
			const second = RasputinInit(validOptions);
			clients.push(first, second);
			expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 2);
			await first.close();
			await second.close();
			expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException + 1);
		} finally {
			removeProcessListener('uncaughtException', host);
		}
		expect(listenerSnapshot()).toEqual(before);
	});

	test('application signal listeners plus multiple inits stay host-owned', async () => {
		const before = listenerSnapshot();
		const host = () => {};
		process.on('SIGTERM', host);
		try {
			const first = RasputinInit(validOptions);
			const second = RasputinInit(validOptions);
			clients.push(first, second);
			expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM + 2);
			await first.close();
			await second.close();
			expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM + 1);
		} finally {
			removeProcessListener('SIGTERM', host);
		}
		expect(listenerSnapshot()).toEqual(before);
	});
});
