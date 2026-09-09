/**
 * Values are frozen on the hot path as a redacted structural snapshot, then encoded
 * to wire JSON only when an error snapshot is materialized.
 */

import { encodeFrozen, encodeFrozenWithBytes } from './encode-frozen';
import type { ExecutionRecorderOptions } from './execution-recorder-types';
import { createValueFreezer, type FrozenSnapshot } from './value-freeze';

export { jsonLiteralUtf8Bytes } from './encode-frozen';
export type { FrozenSnapshot } from './value-freeze';

export type SafeSerializedValue = {
	value: unknown;
	bytes: number;
	/** User-value nodes visited by the bounded traversal; synthetic markers are not counted. */
	visitedNodes: number;
};

export type SafeSerializer = {
	freeze: (value: unknown) => FrozenSnapshot;
	encode: (frozen: unknown) => unknown;
	serialize: (value: unknown) => unknown;
	serializeWithBytes: (value: unknown) => SafeSerializedValue;
};

const usesCustomLimits = (options: ExecutionRecorderOptions) =>
	options.maxDepth !== undefined ||
	options.maxObjectKeys !== undefined ||
	options.maxArrayElements !== undefined ||
	options.maxStringLength !== undefined ||
	options.maxSerializedValueBytes !== undefined ||
	(options.redactKeys !== undefined && options.redactKeys.length > 0);

export const createSafeSerializer = (options: ExecutionRecorderOptions = {}): SafeSerializer => {
	const freezer = createValueFreezer(options);
	const serializeWithBytes = (value: unknown): SafeSerializedValue => {
		const frozen = freezer.freeze(value);
		return encodeFrozenWithBytes(
			frozen.value,
			frozen.visitedNodes,
			freezer.limits.maxSerializedValueBytes,
		);
	};
	return {
		freeze: freezer.freeze,
		encode: encodeFrozen,
		serialize: (value) => serializeWithBytes(value).value,
		serializeWithBytes,
	};
};

const defaultSerializer = createSafeSerializer();

export const safeSerializeWithBytes = (
	value: unknown,
	options: ExecutionRecorderOptions = {},
): SafeSerializedValue =>
	(usesCustomLimits(options)
		? createSafeSerializer(options)
		: defaultSerializer
	).serializeWithBytes(value);

export const safeSerialize = (value: unknown, options: ExecutionRecorderOptions = {}): unknown =>
	safeSerializeWithBytes(value, options).value;
