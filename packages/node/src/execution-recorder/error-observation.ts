import type { ErrorObservation } from '@rasputin-ai/core';

export type ObservationProvenance = 'instrumented-throw' | 'scope-observe';

export type ObservationBinding = {
	owner: object;
	ownerGeneration: number;
	recordingId: string;
	recordingGeneration: number;
	occurrenceId: number;
	provenance: ObservationProvenance;
};

const bindings = new WeakMap<object, ObservationBinding>();

export const mintErrorObservation = (binding: ObservationBinding): ErrorObservation => {
	const observation = Object.freeze(Object.create(null));
	bindings.set(observation, binding);
	return observation as ErrorObservation;
};

export const bindingForObservation = (value: unknown): ObservationBinding | undefined => {
	if (typeof value !== 'object' || value === null) return undefined;
	return bindings.get(value);
};

export const inertErrorObservation = (): ErrorObservation => {
	return Object.freeze(Object.create(null)) as ErrorObservation;
};
