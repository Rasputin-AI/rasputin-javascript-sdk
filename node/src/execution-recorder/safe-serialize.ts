/**
 * Runtime values must be snapshotted before they mutate, but arbitrary JavaScript graphs can be huge,
 * cyclic, stateful, or secret-bearing. This serializer creates deterministic bounded values and
 * performs mandatory in-process credential redaction because data cannot be made safe after it has
 * already left the customer's process.
 */
import { Buffer } from 'node:buffer';

import type { ExecutionRecorderOptions } from './execution-recorder-types';

const DEFAULT_REDACT_KEYS = new Set([
	'password',
	'token',
	'authorization',
	'cookie',
	'secret',
	'apikey',
	'creditcard',
]);

const defaults = {
	maxDepth: 3,
	maxObjectKeys: 30,
	maxArrayElements: 20,
	maxStringLength: 500,
	maxSerializedValueBytes: 8 * 1024,
} as const;

type SerializeLimits = {
	maxDepth: number;
	maxObjectKeys: number;
	maxArrayElements: number;
	maxStringLength: number;
	maxSerializedValueBytes: number;
};

const truncation = (reason: string, extra: Record<string, unknown> = {}) => ({
	__rasputin_truncated: true,
	__reason: reason,
	...extra,
});

const typeMarker = (type: string, value?: unknown) => ({
	__rasputin_type: type,
	...(value === undefined ? {} : { value }),
});

const redact = (item: unknown, redactKeys: ReadonlySet<string>, seen: WeakSet<object>): unknown => {
	if (!item || typeof item !== 'object') return item;
	if (seen.has(item)) return item;

	seen.add(item);
	if (Array.isArray(item)) {
		return item.map((entry) => redact(entry, redactKeys, seen));
	}

	for (const [key, child] of Object.entries(item)) {
		(item as Record<string, unknown>)[key] = redactKeys.has(key.toLowerCase())
			? '[RASPUTIN_REDACTED]'
			: redact(child, redactKeys, seen);
	}
	return item;
};

const errorValue = (
	error: Error,
	depth: number,
	seen: WeakSet<object>,
	limits: SerializeLimits,
) => ({
	__rasputin_type: 'Error',
	name: error.name,
	message: serializeInner(error.message, depth + 1, seen, limits),
	...(error.stack ? { stack: serializeInner(error.stack, depth + 1, seen, limits) } : {}),
});

const serializeInner = (
	value: unknown,
	depth: number,
	seen: WeakSet<object>,
	limits: SerializeLimits,
): unknown => {
	if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
	if (typeof value === 'string') {
		if (value.length <= limits.maxStringLength) return value;
		return truncation('max_string_length', {
			__original_length: value.length,
			value: value.slice(0, limits.maxStringLength),
		});
	}
	if (typeof value === 'undefined') return typeMarker('undefined');
	if (typeof value === 'bigint') return typeMarker('bigint', value.toString());
	if (typeof value === 'symbol') return typeMarker('symbol', String(value));
	if (typeof value === 'function') return typeMarker('function', value.name || 'anonymous');
	if (depth >= limits.maxDepth) return truncation('max_depth');
	if (typeof value !== 'object') return typeMarker(typeof value);
	if (seen.has(value)) return typeMarker('circular');
	seen.add(value);

	try {
		if (value instanceof Error) return errorValue(value, depth, seen, limits);
		if (value instanceof Date) return typeMarker('Date', value.toISOString());
		if (Buffer.isBuffer(value)) {
			return typeMarker('Buffer', {
				byteLength: value.byteLength,
				base64: value.subarray(0, limits.maxStringLength).toString('base64'),
				...(value.byteLength > limits.maxStringLength ? { __rasputin_truncated: true } : {}),
			});
		}
		if (value instanceof Promise) return typeMarker('Promise');
		if (value instanceof Map) {
			const entries = [];
			for (const entry of value.entries()) {
				if (entries.length >= limits.maxArrayElements) break;
				entries.push([
					serializeInner(entry[0], depth + 1, seen, limits),
					serializeInner(entry[1], depth + 1, seen, limits),
				]);
			}
			return {
				__rasputin_type: 'Map',
				entries,
				...(value.size > limits.maxArrayElements
					? truncation('max_array_elements', { __original_length: value.size })
					: {}),
			};
		}
		if (value instanceof Set) {
			const items = [];
			for (const item of value.values()) {
				if (items.length >= limits.maxArrayElements) break;
				items.push(serializeInner(item, depth + 1, seen, limits));
			}
			return {
				__rasputin_type: 'Set',
				values: items,
				...(value.size > limits.maxArrayElements
					? truncation('max_array_elements', { __original_length: value.size })
					: {}),
			};
		}
		if (Array.isArray(value)) {
			const maxItems =
				value.length > limits.maxArrayElements ? limits.maxArrayElements - 1 : value.length;
			const items = value
				.slice(0, maxItems)
				.map((item) => serializeInner(item, depth + 1, seen, limits));
			if (value.length > limits.maxArrayElements) {
				items.push(truncation('max_array_elements', { __original_length: value.length }));
			}
			return items;
		}

		const prototype = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null;
		const serialized: Record<string, unknown> = {};
		if (prototype && prototype !== Object.prototype) {
			serialized.__rasputin_type = prototype.constructor?.name ?? 'instance';
		}
		const keys = Object.keys(value);
		const maxKeys = keys.length > limits.maxObjectKeys ? limits.maxObjectKeys - 1 : keys.length;
		for (const key of keys.slice(0, maxKeys)) {
			// Reading through descriptors avoids invoking application getters as a side effect of
			// observation. Runtime capture must never execute additional customer code.
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			serialized[key] =
				descriptor && 'value' in descriptor
					? serializeInner(descriptor.value, depth + 1, seen, limits)
					: typeMarker('accessor');
		}
		if (keys.length > limits.maxObjectKeys) {
			Object.assign(serialized, truncation('max_object_keys', { __original_length: keys.length }));
		}
		return serialized;
	} catch (error) {
		return typeMarker('unserializable', error instanceof Error ? error.message : undefined);
	} finally {
		seen.delete(value);
	}
};

export type SafeSerializedValue = {
	value: unknown;
	bytes: number;
};

/** Safely converts an arbitrary value and reports its bounded JSON byte size. */
export const safeSerializeWithBytes = (
	value: unknown,
	options: ExecutionRecorderOptions = {},
): SafeSerializedValue => {
	const limits: SerializeLimits = {
		maxDepth: options.maxDepth ?? defaults.maxDepth,
		maxObjectKeys: options.maxObjectKeys ?? defaults.maxObjectKeys,
		maxArrayElements: options.maxArrayElements ?? defaults.maxArrayElements,
		maxStringLength: options.maxStringLength ?? defaults.maxStringLength,
		maxSerializedValueBytes: options.maxSerializedValueBytes ?? defaults.maxSerializedValueBytes,
	};
	try {
		const redactKeys = new Set([
			...DEFAULT_REDACT_KEYS,
			...(options.redactKeys ?? []).map((key) => key.toLowerCase()),
		]);

		const serialized = serializeInner(value, 0, new WeakSet(), limits);

		const redacted = redact(serialized, redactKeys, new WeakSet());
		const bytes = Buffer.byteLength(JSON.stringify(redacted), 'utf8');

		const bounded =
			bytes <= limits.maxSerializedValueBytes
				? redacted
				: truncation('max_serialized_value_bytes', { __serialized_bytes: bytes });
		return {
			value: bounded,
			bytes: bounded === redacted ? bytes : Buffer.byteLength(JSON.stringify(bounded), 'utf8'),
		};
	} catch {
		const value = typeMarker('unserializable');
		return { value, bytes: Buffer.byteLength(JSON.stringify(value), 'utf8') };
	}
};

/** Safely converts an arbitrary value to bounded JSON-compatible data. */
export const safeSerialize = (value: unknown, options: ExecutionRecorderOptions = {}): unknown =>
	safeSerializeWithBytes(value, options).value;
