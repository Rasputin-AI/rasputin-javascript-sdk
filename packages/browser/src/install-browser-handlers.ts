/**
 * Observe window error channels without becoming the host error owner.
 *
 * The same Error can arrive through onerror, unhandledrejection, and a
 * framework catch. Capture once and leave default browser behavior alone.
 */
type HandlerClient = {
	captureException: (error: unknown) => void;
};

const RASPUTIN_WINDOW_LISTENER = Symbol.for('rasputin.browser.listener.v1');

type Registered = {
	client: HandlerClient;
};

const registered: Registered[] = [];
let uninstallShared: (() => void) | undefined;
let seenObjects = new WeakSet<object>();
const seenPrimitives = new Map<string, number>();
const PRIMITIVE_DEDUP_MS = 2_000;

const tagListener = <T extends object>(listener: T): T => {
	Object.defineProperty(listener, RASPUTIN_WINDOW_LISTENER, { value: true });
	return listener;
};

const primitiveKey = (value: unknown): string => {
	if (typeof value === 'string') return `s:${value}`;
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
		return `${typeof value}:${String(value)}`;
	}
	if (value === null) return 'null';
	if (value === undefined) return 'undefined';
	return `other:${String(value)}`;
};

export const shouldCaptureBrowserError = (error: unknown): boolean => {
	if (error && typeof error === 'object') {
		if (seenObjects.has(error)) return false;
		seenObjects.add(error);
		return true;
	}
	const key = primitiveKey(error);
	const now = Date.now();
	const previous = seenPrimitives.get(key);
	if (previous !== undefined && now - previous < PRIMITIVE_DEDUP_MS) return false;
	seenPrimitives.set(key, now);
	if (seenPrimitives.size > 64) {
		for (const [item, at] of seenPrimitives) {
			if (now - at >= PRIMITIVE_DEDUP_MS) seenPrimitives.delete(item);
		}
	}
	return true;
};

const captureOnAll = (error: unknown) => {
	for (const entry of registered) {
		try {
			entry.client.captureException(error);
		} catch {
			// never throw from a window handler
		}
	}
};

const installSharedListeners = () => {
	if (uninstallShared) return;
	const target = Reflect.get(globalThis, 'window');
	if (!target || typeof target !== 'object' || !('addEventListener' in target)) return;

	const onError = tagListener((event: Event) => {
		if (!event || typeof event !== 'object') return;
		const error = 'error' in event ? Reflect.get(event, 'error') : undefined;
		if (error !== undefined && error !== null) {
			captureOnAll(error);
			return;
		}
		const message = 'message' in event ? Reflect.get(event, 'message') : undefined;
		captureOnAll(typeof message === 'string' ? message : 'Script error.');
	});

	const onRejection = tagListener((event: Event) => {
		if (!event || typeof event !== 'object') return;
		const reason = 'reason' in event ? Reflect.get(event, 'reason') : undefined;
		captureOnAll(reason);
	});

	try {
		target.addEventListener('error', onError);
		target.addEventListener('unhandledrejection', onRejection);
	} catch {
		return;
	}

	uninstallShared = () => {
		try {
			target.removeEventListener('error', onError);
			target.removeEventListener('unhandledrejection', onRejection);
		} catch {
			// Ignore host teardown races.
		}
		uninstallShared = undefined;
	};
};

export const installBrowserHandlers = (client: HandlerClient): (() => void) => {
	const entry: Registered = { client };
	registered.push(entry);
	installSharedListeners();
	return () => {
		const index = registered.indexOf(entry);
		if (index >= 0) registered.splice(index, 1);
		if (registered.length === 0) uninstallShared?.();
	};
};

export const resetBrowserHandlerDedup = () => {
	seenObjects = new WeakSet<object>();
	seenPrimitives.clear();
};
