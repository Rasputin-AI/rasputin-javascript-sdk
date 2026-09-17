/**
 * Opaque handle for one observed failure occurrence.
 * Only a trusted recorder boundary can mint a handle that later resolves.
 */
export type ErrorObservation = object;

/**
 * Terminal decision: no trustworthy runtime evidence exists for this capture.
 * Core must not search again.
 */
export const runtimeStateUnavailable: unique symbol = Symbol.for(
	'rasputin.runtime-state.unavailable',
);

export type RuntimeStateUnavailable = typeof runtimeStateUnavailable;

export const isRuntimeStateUnavailable = (value: unknown): value is RuntimeStateUnavailable => {
	return value === runtimeStateUnavailable;
};
