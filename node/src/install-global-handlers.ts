import type { RasputinClient } from '@rasputin-ai/core';

export type InstallGlobalHandlersOptions = {
	/**
	 * If Rasputin is the only `uncaughtException` listener, flush then exit the
	 * process (Node does this by default when nobody is listening). If you have
	 * other listeners, Rasputin only reports the error and leaves shutdown to you.
	 */
	exitOnUncaughtException?: boolean;
	/** How long to wait for queued events before exiting. Default: 2000 ms. */
	flushTimeoutMs?: number;
};

const RASPUTIN_PROCESS_LISTENER = Symbol.for('rasputin.process.listener.v1');

const unhandledRejectionMode = (): string => {
	const tokens = [
		...process.execArgv,
		...(process.env.NODE_OPTIONS?.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).map((token) =>
			token.replace(/^"|"$/g, ''),
		),
	];
	for (let index = tokens.length - 1; index >= 0; index--) {
		const token = tokens[index];
		if (!token) continue;
		if (token.startsWith('--unhandled-rejections='))
			return token.slice('--unhandled-rejections='.length);
		if (token === '--unhandled-rejections') return tokens[index + 1] ?? '';
	}
	return 'throw';
};

const isBun = typeof process.versions.bun === 'string';

const unhandledRejectionIsFatal = (): boolean => {
	const mode = unhandledRejectionMode();
	return mode === 'throw' || mode === 'strict';
};

const printDiagnostic = (error: unknown) => {
	if (error instanceof Error) {
		console.error(error.stack ?? `${error.name}: ${error.message}`);
		return;
	}
	console.error(error);
};

const removeProcessListener = process.off.bind(process) as unknown as (
	event: string | symbol,
	listener: (...args: never[]) => void,
) => void;

const tagListener = <T extends object>(listener: T): T => {
	Object.defineProperty(listener, RASPUTIN_PROCESS_LISTENER, { value: true });
	return listener;
};

const hostListenerCount = (event: 'uncaughtException' | 'unhandledRejection'): number => {
	const listeners =
		event === 'uncaughtException'
			? process.listeners('uncaughtException')
			: process.listeners('unhandledRejection');
	return listeners.filter((listener) => !(RASPUTIN_PROCESS_LISTENER in listener)).length;
};

type HandlerClient = Pick<RasputinClient, 'captureException' | 'flush'>;

type RegisteredHandlers = {
	client: HandlerClient;
	exitOnUncaught: boolean;
	flushTimeoutMs: number;
};

const registered: RegisteredHandlers[] = [];
let uninstallProcess: (() => void) | undefined;
let handlingUncaught = false;

const captureOnAll = (error: unknown) => {
	for (const entry of registered) {
		try {
			entry.client.captureException(error);
		} catch {
			// never throw from a process handler
		}
	}
};

const flushAll = async (timeoutMs: number) => {
	await Promise.all(
		registered.map((entry) =>
			entry.client.flush(timeoutMs).catch(() => {
				// swallow
			}),
		),
	);
};

const installSharedListeners = () => {
	if (uninstallProcess) return;

	const onUnhandledRejection = tagListener((reason: unknown) => {
		captureOnAll(reason);
		if (hostListenerCount('unhandledRejection') > 0) return;
		const mode = unhandledRejectionMode();
		if (mode !== 'none') printDiagnostic(reason);
		if (mode === 'warn-with-error-code') process.exitCode = 1;
	});

	const onUncaughtException = tagListener((error: Error, origin?: string) => {
		const exitOnUncaught = registered.some((entry) => entry.exitOnUncaught);
		const flushTimeoutMs = registered.reduce(
			(max, entry) => Math.max(max, entry.flushTimeoutMs),
			2_000,
		);
		if (handlingUncaught) {
			if (exitOnUncaught && hostListenerCount('uncaughtException') === 0) {
				process.exit(1);
			}
			return;
		}
		handlingUncaught = true;

		captureOnAll(error);

		const hostOwns = hostListenerCount('uncaughtException') > 0;
		// Bun continues after a rejection even in throw/strict. Exiting here
		// would make Rasputin the crash owner for a failure Bun would survive.
		const shouldExit = exitOnUncaught && !hostOwns && !(isBun && origin === 'unhandledRejection');
		if (!hostOwns) printDiagnostic(error);
		if (shouldExit) process.exitCode = 1;

		const shutdown = async () => {
			try {
				await flushAll(flushTimeoutMs);
			} catch {
				// swallow
			}
			if (shouldExit) {
				process.exit(1);
				return;
			}
			handlingUncaught = false;
		};

		if (shouldExit) {
			const watchdog = setTimeout(() => process.exit(1), flushTimeoutMs + 50);
			void shutdown().finally(() => clearTimeout(watchdog));
			return;
		}
		void shutdown();
	});

	try {
		process.on('uncaughtException', onUncaughtException);
		// Installing unhandledRejection in throw/strict prevents Node from
		// converting the rejection to uncaughtException, which steals the
		// host's crash/recovery policy. Observe those rejections there instead.
		if (!unhandledRejectionIsFatal()) {
			process.on('unhandledRejection', onUnhandledRejection);
		}
	} catch {
		return;
	}

	uninstallProcess = () => {
		try {
			removeProcessListener('uncaughtException', onUncaughtException);
			removeProcessListener('unhandledRejection', onUnhandledRejection);
		} catch {
			// swallow
		}
		uninstallProcess = undefined;
		handlingUncaught = false;
	};
};

/**
 * Observe process-level failures without becoming the host crash/recovery owner.
 *
 * On Node in the default `throw` / `strict` unhandled-rejection modes, Rasputin
 * does not install `unhandledRejection`. Node then converts the rejection to
 * `uncaughtException` the same way it would without Rasputin, so an existing
 * recoverer still runs and a late `rejectionHandled` is unchanged. Capture
 * happens on `uncaughtException`. Rasputin exits only when no host
 * `uncaughtException` listener is present. Other Rasputin installations in the
 * same process share this listener and are not treated as host recovery.
 *
 * In `warn`, `none`, and `warn-with-error-code`, installing a listener does
 * not change exit policy. Rasputin observes only: it never calls
 * `process.exit` for a rejection, prints when it is the sole host listener and
 * Node would have printed, and sets `exitCode` only for `warn-with-error-code`.
 *
 * Bun is not forced onto Node's conversion model. Bun continues after
 * unhandled rejections even in `throw` / `strict`; Rasputin observes a
 * converted `uncaughtException` but does not exit.
 *
 * Disable this from `RasputinInit({ installGlobalHandlers: false })` when the
 * host owns process diagnostics. SIGINT / SIGTERM / beforeExit flush hooks are
 * separate: `RasputinInit({ installTransportSignalHandlers: false })`.
 */
export const installGlobalHandlers = (
	client: HandlerClient,
	options: InstallGlobalHandlersOptions = {},
): (() => void) => {
	const entry: RegisteredHandlers = {
		client,
		exitOnUncaught: options.exitOnUncaughtException ?? true,
		flushTimeoutMs: options.flushTimeoutMs ?? 2_000,
	};
	registered.push(entry);
	installSharedListeners();

	return () => {
		const index = registered.indexOf(entry);
		if (index >= 0) registered.splice(index, 1);
		if (registered.length === 0) uninstallProcess?.();
	};
};
