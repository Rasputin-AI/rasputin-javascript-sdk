import { afterEach, describe, expect, test } from 'bun:test';
import {
	installBrowserHandlers,
	resetBrowserHandlerDedup,
	shouldCaptureBrowserError,
} from '../src/install-browser-handlers.ts';

afterEach(() => {
	resetBrowserHandlerDedup();
});

describe('browser error handlers', () => {
	test('deduplicates the same Error object across channels', () => {
		const error = new Error('once');
		expect(shouldCaptureBrowserError(error)).toBe(true);
		expect(shouldCaptureBrowserError(error)).toBe(false);
	});

	test('does not call preventDefault and leaves host listeners in place', () => {
		const listeners = new Map<string, Set<(event: Event) => void>>();
		const windowRef = {
			addEventListener: (type: string, listener: (event: Event) => void) => {
				const bucket = listeners.get(type) ?? new Set();
				bucket.add(listener);
				listeners.set(type, bucket);
			},
			removeEventListener: (type: string, listener: (event: Event) => void) => {
				listeners.get(type)?.delete(listener);
			},
		};
		Reflect.set(globalThis, 'window', windowRef);
		try {
			const captured: unknown[] = [];
			const uninstall = installBrowserHandlers({
				captureException: (error) => {
					captured.push(error);
				},
			});
			const error = new Error('host still owns this');
			const event = {
				error,
				preventDefault() {
					throw new Error('handlers must not call preventDefault');
				},
			};
			for (const listener of listeners.get('error') ?? []) {
				listener(event as unknown as Event);
			}
			expect(captured).toEqual([error]);
			uninstall();
			expect(listeners.get('error')?.size ?? 0).toBe(0);
		} finally {
			Reflect.deleteProperty(globalThis, 'window');
		}
	});
});
