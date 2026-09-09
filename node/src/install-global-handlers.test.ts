import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { installGlobalHandlers } from './install-global-handlers';

afterEach(() => {
	process.exitCode = undefined;
});

afterAll(() => {
	process.exitCode = 0;
});

const probe = resolve('node/src/install-global-handlers-probe.ts');

let nodeProbe: string | undefined;

const nodeProbePath = async (): Promise<string> => {
	if (nodeProbe) return nodeProbe;
	const built = await Bun.build({
		entrypoints: [probe],
		target: 'node',
		format: 'esm',
	});
	const artifact = built.outputs[0];
	if (!built.success || !artifact) {
		throw new Error(
			built.logs.map((log) => String(log)).join('\n') || 'handler probe build failed',
		);
	}
	const outfile = join(tmpdir(), `rasputin-handler-probe-${process.pid}.mjs`);
	await Bun.write(outfile, artifact);
	nodeProbe = outfile;
	return outfile;
};

afterAll(async () => {
	if (!nodeProbe) return;
	try {
		await Bun.file(nodeProbe).unlink();
	} catch {
		// Temp probe leftover is harmless.
	}
});

const runProbe = (
	runtime: 'bun' | 'node',
	kind: 'plain' | 'rasputin',
	mode: string,
	args: string[] = [],
	entry = probe,
) => {
	const command = runtime === 'bun' ? process.execPath : 'node';
	const started = Date.now();
	const result = spawnSync(command, [...args, entry, kind, mode], {
		encoding: 'utf8',
		cwd: resolve('.'),
	});
	return { ...result, elapsedMs: Date.now() - started };
};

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

	test('does not install unhandledRejection in the default throw mode', async () => {
		const captured: unknown[] = [];
		let exitCalled = false;
		const originalExit = process.exit;
		const originalExitCode = process.exitCode;
		process.exit = (() => {
			exitCalled = true;
			return undefined as never;
		}) as typeof process.exit;
		const before = process.listenerCount('unhandledRejection');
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
			expect(process.listenerCount('unhandledRejection')).toBe(before);
			process.emit('unhandledRejection', new TypeError('rejected'), Promise.resolve());
			await Bun.sleep(10);
			expect(captured).toHaveLength(0);
			expect(exitCalled).toBe(false);
		} finally {
			uninstall();
			process.exit = originalExit;
			process.exitCode = originalExitCode;
		}
	});

	test('warn-mode unhandledRejection is observed and never exits', async () => {
		const previous = process.env.NODE_OPTIONS;
		process.env.NODE_OPTIONS = '--unhandled-rejections=warn';
		const captured: unknown[] = [];
		let exitCalled = false;
		const originalExit = process.exit;
		process.exit = (() => {
			exitCalled = true;
			return undefined as never;
		}) as typeof process.exit;
		const uninstall = installGlobalHandlers(
			{
				captureException: (error) => {
					captured.push(error);
				},
				flush: async () => {},
			},
			{ exitOnUncaughtException: true },
		);

		try {
			process.emit('unhandledRejection', new TypeError('warned'), Promise.resolve());
			await Bun.sleep(20);
			expect(captured).toHaveLength(1);
			expect((captured[0] as Error).message).toBe('warned');
			expect(exitCalled).toBe(false);
		} finally {
			uninstall();
			process.exit = originalExit;
			if (previous === undefined) delete process.env.NODE_OPTIONS;
			else process.env.NODE_OPTIONS = previous;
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

	test('resets handlingUncaught after a recovered exception so a later one is not forced to exit', async () => {
		let exitCalled = false;
		const originalExit = process.exit;
		process.exit = (() => {
			exitCalled = true;
			return undefined as never;
		}) as typeof process.exit;

		const uninstall = installGlobalHandlers(
			{
				captureException: () => {},
				flush: async () => {},
			},
			{ exitOnUncaughtException: false },
		);

		try {
			process.emit('uncaughtException', new Error('first'));
			await Bun.sleep(30);
			process.emit('uncaughtException', new Error('second'));
			await Bun.sleep(30);
			expect(exitCalled).toBe(false);
		} finally {
			uninstall();
			process.exit = originalExit;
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

	test('does not exit on a second exception while flushing if another listener is present', async () => {
		let exitCalled = false;
		const originalExit = process.exit;
		process.exit = (() => {
			exitCalled = true;
			return undefined as never;
		}) as typeof process.exit;
		const other = () => {};
		process.on('uncaughtException', other);
		let releaseFlush: () => void = () => {};
		const hang = new Promise<void>((resolve) => {
			releaseFlush = resolve;
		});
		const uninstall = installGlobalHandlers(
			{
				captureException: () => {},
				flush: async () => hang,
			},
			{ exitOnUncaughtException: true },
		);

		try {
			process.emit('uncaughtException', new Error('first'));
			process.emit('uncaughtException', new Error('second'));
			expect(exitCalled).toBe(false);
		} finally {
			releaseFlush();
			uninstall();
			removeProcessListener('uncaughtException', other);
			process.exit = originalExit;
		}
	});
});

describe('process rejection and fatal-error semantics', () => {
	const runtimes = ['bun', 'node'] as const;

	for (const runtime of runtimes) {
		test(`${runtime} fatal unhandledRejection matches the host when Rasputin is the only listener`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const plain = runProbe(runtime, 'plain', 'unhandled', [], entry);
			const rasputin = runProbe(runtime, 'rasputin', 'unhandled', [], entry);
			expect(rasputin.status).toBe(plain.status);
			if (plain.status !== 0) {
				expect(rasputin.stderr).toContain('probe-unhandled');
				expect(rasputin.stdout).not.toContain('continued');
			} else {
				expect(rasputin.stdout).toContain('continued');
			}
			expect(rasputin.elapsedMs).toBeLessThan(2_000);
		});

		test(`${runtime} empty-loop unhandledRejection matches the host`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const plain = runProbe(runtime, 'plain', 'unhandled-empty', [], entry);
			const rasputin = runProbe(runtime, 'rasputin', 'unhandled-empty', [], entry);
			expect(rasputin.status).toBe(plain.status);
			if (plain.status !== 0) {
				expect(rasputin.stderr).toContain('probe-unhandled');
			}
			expect(rasputin.elapsedMs).toBeLessThan(2_000);
		});

		test(`${runtime} recovering uncaughtException still recovers from a rejection`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const plain = runProbe(runtime, 'plain', 'ue-recover', [], entry);
			const rasputin = runProbe(runtime, 'rasputin', 'ue-recover', [], entry);
			expect(rasputin.status).toBe(plain.status);
			if (plain.stdout.includes('ue-recovered')) {
				expect(rasputin.stdout).toContain('ue-recovered');
			}
			if (plain.stdout.includes('continued')) {
				expect(rasputin.stdout).toContain('continued');
				expect(rasputin.status).toBe(0);
			}
		});

		test(`${runtime} existing unhandledRejection listener still runs`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const plain = runProbe(runtime, 'plain', 'ur-existing', [], entry);
			const rasputin = runProbe(runtime, 'rasputin', 'ur-existing', [], entry);
			expect(rasputin.status).toBe(plain.status);
			expect(rasputin.stdout).toContain('ur-handled');
			if (plain.stdout.includes('continued')) {
				expect(rasputin.stdout).toContain('continued');
			}
		});

		test(`${runtime} both host listeners keep host policy`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const plain = runProbe(runtime, 'plain', 'both', [], entry);
			const rasputin = runProbe(runtime, 'rasputin', 'both', [], entry);
			expect(rasputin.status).toBe(plain.status);
			expect(rasputin.stdout).toContain('ur-handled');
			if (plain.stdout.includes('ue-recovered')) {
				expect(rasputin.stdout).toContain('ue-recovered');
			} else {
				expect(rasputin.stdout).not.toContain('ue-recovered');
			}
			if (plain.stdout.includes('continued')) {
				expect(rasputin.stdout).toContain('continued');
			}
		});

		test(`${runtime} late rejectionHandled matches the host`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const plain = runProbe(runtime, 'plain', 'late-handled', [], entry);
			const rasputin = runProbe(runtime, 'rasputin', 'late-handled', [], entry);
			expect(rasputin.status).toBe(plain.status);
			if (plain.stdout.includes('late-caught')) {
				expect(rasputin.stdout).toContain('late-caught');
			}
			if (plain.stdout.includes('continued')) {
				expect(rasputin.stdout).toContain('continued');
			}
		});

		test(`${runtime} late catch with a recovering uncaughtException matches the host`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const plain = runProbe(runtime, 'plain', 'late-handled-ue', [], entry);
			const rasputin = runProbe(runtime, 'rasputin', 'late-handled-ue', [], entry);
			expect(rasputin.status).toBe(plain.status);
			if (plain.stdout.includes('ue-recovered')) {
				expect(rasputin.stdout).toContain('ue-recovered');
			}
			if (plain.stdout.includes('continued')) {
				expect(rasputin.stdout).toContain('continued');
			}
		});

		test(`${runtime} fatal uncaughtException still prints and exits`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const plain = runProbe(runtime, 'plain', 'uncaught', [], entry);
			const rasputin = runProbe(runtime, 'rasputin', 'uncaught', [], entry);
			expect(rasputin.status).not.toBe(0);
			expect(rasputin.status).toBe(plain.status);
			expect(rasputin.stderr).toContain('probe-uncaught');
			expect(rasputin.elapsedMs).toBeLessThan(2_000);
		});

		test(`${runtime} warn-mode unhandledRejection stays nonfatal`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const rasputin = runProbe(
				runtime,
				'rasputin',
				'unhandled',
				['--unhandled-rejections=warn'],
				entry,
			);
			expect(rasputin.status).toBe(0);
			expect(rasputin.stdout).toContain('continued');
			expect(rasputin.stderr).toContain('probe-unhandled');
		});

		test(`${runtime} strict unhandledRejection matches the host`, async () => {
			const entry = runtime === 'node' ? await nodeProbePath() : probe;
			const args = ['--unhandled-rejections=strict'];
			const plain = runProbe(runtime, 'plain', 'unhandled', args, entry);
			const rasputin = runProbe(runtime, 'rasputin', 'unhandled', args, entry);
			expect(rasputin.status).toBe(plain.status);
		});
	}
});
