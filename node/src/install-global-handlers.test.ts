import { describe, expect, test } from 'bun:test';
import { installGlobalHandlers } from './install-global-handlers';

// Bun's Process.off override only lists "memoryPressure".
const removeProcessListener = process.off.bind(process) as unknown as (
	event: string | symbol,
	listener: (...args: never[]) => void,
) => void;

describe('installGlobalHandlers', () => {
	test('uncaughtException captures, flushes, and does not exit when disabled', async () => {
		const captured: unknown[] = [];
		let flushed = false;

		const uninstall = installGlobalHandlers(
			{
				captureException: (error) => {
					captured.push(error);
				},
				flush: async () => {
					flushed = true;
				},
			},
			{ exitOnUncaughtException: false },
		);

		try {
			process.emit('uncaughtException', new Error('outside-handler'));
			await Bun.sleep(30);
			expect(captured).toHaveLength(1);
			expect((captured[0] as Error).message).toBe('outside-handler');
			expect(flushed).toBe(true);
		} finally {
			uninstall();
		}
	});

	test('unhandledRejection captures the reason', async () => {
		const captured: unknown[] = [];
		const uninstall = installGlobalHandlers(
			{
				captureException: (error) => {
					captured.push(error);
				},
				flush: async () => {},
			},
			{ exitOnUncaughtException: false },
		);

		try {
			process.emit('unhandledRejection', new TypeError('rejected'), Promise.resolve());
			await Bun.sleep(10);
			expect(captured).toHaveLength(1);
			expect((captured[0] as Error).message).toBe('rejected');
		} finally {
			uninstall();
		}
	});

	test('handler errors never escape', async () => {
		const uninstall = installGlobalHandlers(
			{
				captureException: () => {
					throw new Error('sdk-bug');
				},
				flush: async () => {
					throw new Error('flush-bug');
				},
			},
			{ exitOnUncaughtException: false },
		);

		try {
			expect(() => process.emit('uncaughtException', new Error('host'))).not.toThrow();
			await Bun.sleep(20);
		} finally {
			uninstall();
		}
	});

	test('does not exit when another uncaughtException listener is present', async () => {
		let exitCalled = false;
		const originalExit = process.exit;
		process.exit = (() => {
			exitCalled = true;
			return undefined as never;
		}) as typeof process.exit;

		const other = () => {};
		process.on('uncaughtException', other);

		const uninstall = installGlobalHandlers(
			{
				captureException: () => {},
				flush: async () => {},
			},
			{ exitOnUncaughtException: true },
		);

		try {
			process.emit('uncaughtException', new Error('shared'));
			await Bun.sleep(30);
			expect(exitCalled).toBe(false);
		} finally {
			uninstall();
			removeProcessListener('uncaughtException', other);
			process.exit = originalExit;
		}
	});
});
