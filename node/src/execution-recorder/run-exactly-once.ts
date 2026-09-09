/**
 * Run `callback` exactly once even when the store primitive throws. Used by
 * generated `H.run` so a Rasputin ALS failure cannot skip or double-run the
 * customer body, or replace its result.
 */
export const runExactlyOnce = function __rasputinHandleRun__<T>(
	invoke: (callback: () => T) => T,
	callback: () => T,
): T {
	let outcome: { kind: 'value'; value: T } | { kind: 'throw'; error: unknown } | undefined;
	const wrapped = function __rasputinHandleRun__(): T {
		try {
			const value = callback();
			outcome = { kind: 'value', value };
			return value;
		} catch (caught) {
			outcome = { kind: 'throw', error: caught };
			throw caught;
		}
	};
	try {
		invoke(wrapped);
	} catch {
		// Store failures must not replace the customer result.
	}
	if (outcome?.kind === 'throw') throw outcome.error;
	if (outcome?.kind === 'value') return outcome.value;
	return callback();
};
