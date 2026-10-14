/**
 * Shared call-handle protocol.
 *
 * leave / fail / end / run / suspend / resume are the carrier seam. Browser
 * and Node supply their own carriers; this file only defines the handle and
 * failure-isolation wrappers.
 */
import { runExactlyOnce } from './run-exactly-once';

export type CallHandle = {
	leave: (value?: unknown) => unknown;
	fail: (error: unknown, liveArgs?: ArrayLike<unknown>) => void;
	end: () => void;
	run: <T>(callback: () => T) => T;
	suspend: (value?: unknown) => unknown;
	resume: (value?: unknown) => unknown;
};

const sharedPassthroughHandle: CallHandle = {
	leave: (value) => value,
	fail: () => {},
	end: () => {},
	run: function __rasputinHandleRun__(callback) {
		return runExactlyOnce((invoke) => invoke(), callback);
	},
	suspend: (value) => value,
	resume: (value) => value,
};

export const passthroughHandle = (): CallHandle => sharedPassthroughHandle;

export const isolateHandle = (handle: CallHandle): CallHandle => ({
	leave: (value) => {
		try {
			return handle.leave(value);
		} catch {
			return value;
		}
	},
	fail: (error, liveArgs) => {
		try {
			handle.fail(error, liveArgs);
		} catch {
			// Recorder failures must not replace the application's error.
		}
	},
	end: () => {
		try {
			handle.end();
		} catch {
			// Recorder failures must not replace the application's result.
		}
	},
	run: function __rasputinHandleRun__(callback) {
		return runExactlyOnce((invoke) => handle.run(invoke), callback);
	},
	suspend: (value) => {
		try {
			return handle.suspend(value);
		} catch {
			return value;
		}
	},
	resume: (value) => {
		try {
			return handle.resume(value);
		} catch {
			return value;
		}
	},
});
