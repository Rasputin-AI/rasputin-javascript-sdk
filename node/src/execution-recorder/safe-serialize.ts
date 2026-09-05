/**
 * Runtime values must be snapshotted before they mutate, but arbitrary JavaScript graphs can be huge,
 * cyclic, stateful, or secret-bearing. This serializer creates deterministic bounded values and
 * performs mandatory in-process credential redaction because data cannot be made safe after it has
 * already left the customer's process.
 */
import { Buffer } from 'node:buffer';

import type { ExecutionRecorderOptions } from './execution-recorder-types';

const DEFAULT_REDACT_KEYS = [
	'password',
	'token',
	'authorization',
	'cookie',
	'secret',
	'apikey',
	'creditcard',
] as const;

const defaults = {
	maxDepth: 3,
	maxObjectKeys: 30,
	maxArrayElements: 20,
	maxStringLength: 500,
	maxSerializedValueBytes: 8 * 1024,
} as const;

const TYPE_MARKER_OPEN = '{"__rasputin_type":"';
const TYPE_MARKER_VALUE_MID = '","value":"';
const TYPE_MARKER_CLOSE = '"}';
const UNDEFINED_MARKER_BYTES =
	TYPE_MARKER_OPEN.length + 'undefined'.length + TYPE_MARKER_CLOSE.length;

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

const REDACTED = '[RASPUTIN_REDACTED]';

const compileLimits = (options: ExecutionRecorderOptions): SerializeLimits => ({
	maxDepth: options.maxDepth ?? defaults.maxDepth,
	maxObjectKeys: options.maxObjectKeys ?? defaults.maxObjectKeys,
	maxArrayElements: options.maxArrayElements ?? defaults.maxArrayElements,
	maxStringLength: options.maxStringLength ?? defaults.maxStringLength,
	maxSerializedValueBytes: options.maxSerializedValueBytes ?? defaults.maxSerializedValueBytes,
});

const compileRedactKeys = (options: ExecutionRecorderOptions): ReadonlySet<string> => {
	if (!options.redactKeys?.length) return new Set(DEFAULT_REDACT_KEYS);
	return new Set([...DEFAULT_REDACT_KEYS, ...options.redactKeys.map((key) => key.toLowerCase())]);
};

const isJsonSafeString = (value: string): boolean => {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 32 || code === 34 || code === 92) return false;
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) return false;
			index++;
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) return false;
	}
	return true;
};

const typeMarkerWithValueBytes = (type: string, jsonSafeValue: string): number =>
	TYPE_MARKER_OPEN.length +
	type.length +
	TYPE_MARKER_VALUE_MID.length +
	Buffer.byteLength(jsonSafeValue, 'utf8') +
	TYPE_MARKER_CLOSE.length;

const primitiveFastPath = (
	value: unknown,
	maxStringLength: number,
): SafeSerializedValue | undefined => {
	if (value === null) return { value: null, bytes: 4, visitedNodes: 1 };
	if (typeof value === 'boolean') return { value, bytes: value ? 4 : 5, visitedNodes: 1 };
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return { value, bytes: 4, visitedNodes: 1 };
		if (Object.is(value, -0)) return { value, bytes: 1, visitedNodes: 1 };
		return { value, bytes: String(value).length, visitedNodes: 1 };
	}
	if (typeof value === 'string') {
		if (value.length > maxStringLength || !isJsonSafeString(value)) return undefined;
		return { value, bytes: 2 + Buffer.byteLength(value, 'utf8'), visitedNodes: 1 };
	}
	if (typeof value === 'undefined') {
		return {
			value: { __rasputin_type: 'undefined' },
			bytes: UNDEFINED_MARKER_BYTES,
			visitedNodes: 1,
		};
	}
	if (typeof value === 'bigint') {
		const digits = value.toString();
		return {
			value: { __rasputin_type: 'bigint', value: digits },
			bytes: typeMarkerWithValueBytes('bigint', digits),
			visitedNodes: 1,
		};
	}
	if (typeof value === 'symbol') {
		const text = String(value);
		if (!isJsonSafeString(text)) return undefined;
		return {
			value: { __rasputin_type: 'symbol', value: text },
			bytes: typeMarkerWithValueBytes('symbol', text),
			visitedNodes: 1,
		};
	}
	if (typeof value === 'function') {
		const name = value.name || 'anonymous';
		if (!isJsonSafeString(name)) return undefined;
		return {
			value: { __rasputin_type: 'function', value: name },
			bytes: typeMarkerWithValueBytes('function', name),
			visitedNodes: 1,
		};
	}
	return undefined;
};

export type SafeSerializedValue = {
	value: unknown;
	bytes: number;
	/** User-value nodes visited by the bounded traversal; synthetic markers are not counted. */
	visitedNodes: number;
};

export type SafeSerializer = {
	serialize: (value: unknown) => unknown;
	serializeWithBytes: (value: unknown) => SafeSerializedValue;
};

export const createSafeSerializer = (options: ExecutionRecorderOptions = {}): SafeSerializer => {
	const limits = compileLimits(options);
	const redactKeys = compileRedactKeys(options);

	const serializeInner = (
		value: unknown,
		depth: number,
		seen: WeakSet<object> | undefined,
		metrics: { visitedNodes: number },
	): unknown => {
		metrics.visitedNodes++;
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

		const tracking = seen ?? new WeakSet<object>();
		if (tracking.has(value)) return typeMarker('circular');
		tracking.add(value);

		try {
			if (value instanceof Error) {
				return {
					__rasputin_type: 'Error',
					name: value.name,
					message: serializeInner(value.message, depth + 1, tracking, metrics),
					...(value.stack
						? { stack: serializeInner(value.stack, depth + 1, tracking, metrics) }
						: {}),
				};
			}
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
						serializeInner(entry[0], depth + 1, tracking, metrics),
						serializeInner(entry[1], depth + 1, tracking, metrics),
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
					items.push(serializeInner(item, depth + 1, tracking, metrics));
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
				const items = [];
				for (let index = 0; index < maxItems; index++) {
					items.push(serializeInner(value[index], depth + 1, tracking, metrics));
				}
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
			for (let index = 0; index < maxKeys; index++) {
				const key = keys[index];
				if (key === undefined) continue;
				if (redactKeys.has(key.toLowerCase())) {
					serialized[key] = REDACTED;
					continue;
				}
				// Reading through descriptors avoids invoking application getters as a side effect of
				// observation. Runtime capture must never execute additional customer code.
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				serialized[key] =
					descriptor && 'value' in descriptor
						? serializeInner(descriptor.value, depth + 1, tracking, metrics)
						: typeMarker('accessor');
			}
			if (keys.length > limits.maxObjectKeys) {
				Object.assign(
					serialized,
					truncation('max_object_keys', { __original_length: keys.length }),
				);
			}
			return serialized;
		} catch (error) {
			return typeMarker('unserializable', error instanceof Error ? error.message : undefined);
		} finally {
			tracking.delete(value);
		}
	};

	const boundedOversize = (bytes: number, visitedNodes: number): SafeSerializedValue => {
		const bounded = truncation('max_serialized_value_bytes', { __serialized_bytes: bytes });
		return {
			value: bounded,
			bytes: Buffer.byteLength(JSON.stringify(bounded), 'utf8'),
			visitedNodes,
		};
	};

	const serializeWithBytes = (value: unknown): SafeSerializedValue => {
		const fast = primitiveFastPath(value, limits.maxStringLength);
		if (fast) {
			return fast.bytes <= limits.maxSerializedValueBytes
				? fast
				: boundedOversize(fast.bytes, fast.visitedNodes);
		}

		const metrics = { visitedNodes: 0 };
		try {
			const serialized = serializeInner(value, 0, undefined, metrics);
			const bytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8');
			if (bytes <= limits.maxSerializedValueBytes) {
				return { value: serialized, bytes, visitedNodes: metrics.visitedNodes };
			}
			return boundedOversize(bytes, metrics.visitedNodes);
		} catch {
			const failed = typeMarker('unserializable');
			return {
				value: failed,
				bytes: Buffer.byteLength(JSON.stringify(failed), 'utf8'),
				visitedNodes: metrics.visitedNodes,
			};
		}
	};

	return {
		serialize: (value) => serializeWithBytes(value).value,
		serializeWithBytes,
	};
};

const defaultSerializer = createSafeSerializer();

const usesCustomLimits = (options: ExecutionRecorderOptions) =>
	options.maxDepth !== undefined ||
	options.maxObjectKeys !== undefined ||
	options.maxArrayElements !== undefined ||
	options.maxStringLength !== undefined ||
	options.maxSerializedValueBytes !== undefined ||
	(options.redactKeys !== undefined && options.redactKeys.length > 0);

/** Safely converts an arbitrary value and reports its bounded JSON byte size. */
export const safeSerializeWithBytes = (
	value: unknown,
	options: ExecutionRecorderOptions = {},
): SafeSerializedValue =>
	(usesCustomLimits(options)
		? createSafeSerializer(options)
		: defaultSerializer
	).serializeWithBytes(value);

/** Safely converts an arbitrary value to bounded JSON-compatible data. */
export const safeSerialize = (value: unknown, options: ExecutionRecorderOptions = {}): unknown =>
	safeSerializeWithBytes(value, options).value;
