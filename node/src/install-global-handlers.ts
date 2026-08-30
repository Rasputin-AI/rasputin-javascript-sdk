import type { RasputinClient } from '@rasputin-ai/core';

export type InstallGlobalHandlersOptions = {
	/**
	 * When we are the only `uncaughtException` listener, flush then `process.exit(1)`
	 * (Node's default is suppressed by any listener). When other listeners exist,
	 * capture + flush only — they own graceful shutdown / exit.
	 */
	exitOnUncaughtException?: boolean;
	/** Flush budget before exit. Default 2000ms. */
	flushTimeoutMs?: number;
};

// Bun's Process.off override only lists "memoryPressure".
const removeProcessListener = process.off.bind(process) as unknown as (
	event: string | symbol,
	listener: (...args: never[]) => void,
) => void;

/**
 * Capture process-level failures outside any request handler.
 * `uncaughtException`: capture → flush → exit only if we are the sole listener.
 * `unhandledRejection`: capture only (do not exit).
 */
export const installGlobalHandlers = (
	client: Pick<RasputinClient, 'captureException' | 'flush'>,
	options: InstallGlobalHandlersOptions = {},
): (() => void) => {
	const exitOnUncaught = options.exitOnUncaughtException ?? true;
	const flushTimeoutMs = options.flushTimeoutMs ?? 2_000;
	let handlingUncaught = false;

	const onUnhandledRejection = (reason: unknown) => {
		try {
			client.captureException(reason);
		} catch {
			// never throw from a process handler
		}
	};

	const onUncaughtException = (error: Error) => {
		if (handlingUncaught) {
			process.exit(1);
			return;
		}
		handlingUncaught = true;

		try {
			client.captureException(error);
		} catch {
			// swallow
		}

		const soleListener = process.listenerCount('uncaughtException') <= 1;

		const shutdown = async () => {
			try {
				await client.flush(flushTimeoutMs);
			} catch {
				// swallow
			}
			if (exitOnUncaught && soleListener) process.exit(1);
		};

		void shutdown();
	};

	try {
		process.on('uncaughtException', onUncaughtException);
		process.on('unhandledRejection', onUnhandledRejection);
	} catch {
		return () => {};
	}

	return () => {
		try {
			removeProcessListener('uncaughtException', onUncaughtException);
			removeProcessListener('unhandledRejection', onUnhandledRejection);
		} catch {
			// swallow
		}
	};
};
