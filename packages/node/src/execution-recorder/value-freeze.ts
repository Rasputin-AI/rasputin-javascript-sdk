/**
 * Hot-path snapshot: copy historical state without building transport JSON or counting
 * escaped UTF-8 bytes. Redaction happens at ingest, not during capture.
 */
import { Buffer } from 'node:buffer';
import { types } from 'node:util';

import { RASPUTIN_WIRE_TAG } from '@rasputin-ai/core';
import type { ExecutionRecorderOptions } from './execution-recorder-types';

const defaults = {
	maxDepth: 3,
	maxObjectKeys: 30,
	maxArrayElements: 20,
	maxStringLength: 500,
	maxSerializedValueBytes: 16 * 1024,
} as const;

export type FreezeLimits = {
	maxDepth: number;
	maxObjectKeys: number;
	maxArrayElements: number;
	maxStringLength: number;
	maxSerializedValueBytes: number;
};

export const compileFreezeLimits = (options: ExecutionRecorderOptions): FreezeLimits => ({
	maxDepth: options.maxDepth ?? defaults.maxDepth,
	maxObjectKeys: options.maxObjectKeys ?? defaults.maxObjectKeys,
	maxArrayElements: options.maxArrayElements ?? defaults.maxArrayElements,
	maxStringLength: options.maxStringLength ?? defaults.maxStringLength,
	maxSerializedValueBytes: options.maxSerializedValueBytes ?? defaults.maxSerializedValueBytes,
});

export const FROZEN = Symbol('rasputin.frozen');

export type FrozenKind =
	| 'undefined'
	| 'NaN'
	| 'Infinity'
	| '-Infinity'
	| '-0'
	| 'bigint'
	| 'symbol'
	| 'function'
	| 'Proxy'
	| 'circular'
	| 'Date'
	| 'Error'
	| 'Buffer'
	| 'Promise'
	| 'Map'
	| 'Set'
	| 'accessor'
	| 'unserializable'
	| 'truncated'
	| 'instance'
	| 'hole'
	| 'record';

export type FrozenRecord = {
	[FROZEN]: 'record';
	keys: string[];
	values: unknown[];
};

export type FrozenAtom = {
	[FROZEN]: FrozenKind;
	value?: unknown;
	name?: string;
	message?: unknown;
	stack?: unknown;
	entries?: unknown;
	values?: unknown;
	keys?: string[];
	type?: string;
	reason?: string;
	originalLength?: number;
	serializedBytes?: number;
	byteLength?: number;
	base64?: string;
	truncated?: true;
	code?: unknown;
	cause?: unknown;
	statusCode?: unknown;
};

export type FrozenSnapshot = {
	value: unknown;
	estimatedBytes: number;
	visitedNodes: number;
	oversize: boolean;
};

const NODE = 24;

const taggedNumberKind = (value: number): FrozenKind | undefined => {
	if (Number.isNaN(value)) return 'NaN';
	if (value === Infinity) return 'Infinity';
	if (value === -Infinity) return '-Infinity';
	if (Object.is(value, -0)) return '-0';
	return undefined;
};

const atom = (kind: FrozenKind, extra: Omit<FrozenAtom, typeof FROZEN> = {}): FrozenAtom => ({
	[FROZEN]: kind,
	...extra,
});

const NO_DATA = Symbol('rasputin.no-data');

const ownValue = (value: object, key: PropertyKey): unknown => {
	try {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor && 'value' in descriptor) return descriptor.value;
		return NO_DATA;
	} catch {
		return NO_DATA;
	}
};

const copyBoundedString = (value: string): string => {
	if (value.length === 0) return value;
	return Buffer.from(value, 'utf16le').toString('utf16le');
};

const nativeErrorStackGet = (() => {
	try {
		return Object.getOwnPropertyDescriptor(Error.prototype, 'stack')?.get;
	} catch {
		return undefined;
	}
})();

const nativeInstanceStackGet = (() => {
	try {
		const probe = new Error('rasputin-stack-probe');
		return Object.getOwnPropertyDescriptor(probe, 'stack')?.get;
	} catch {
		return undefined;
	}
})();

const nativeErrorMessageGet = (() => {
	try {
		return Object.getOwnPropertyDescriptor(Error.prototype, 'message')?.get;
	} catch {
		return undefined;
	}
})();

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object | null;
const typedArrayByteLengthGet = typedArrayProto
	? Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')?.get
	: undefined;
const typedArrayByteOffsetGet = typedArrayProto
	? Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset')?.get
	: undefined;
const typedArrayBufferGet = typedArrayProto
	? Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')?.get
	: undefined;
const dataViewByteLengthGet = Object.getOwnPropertyDescriptor(
	DataView.prototype,
	'byteLength',
)?.get;
const domExceptionNameGet =
	typeof DOMException === 'undefined'
		? undefined
		: Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get;
const domExceptionMessageGet =
	typeof DOMException === 'undefined'
		? undefined
		: Object.getOwnPropertyDescriptor(DOMException.prototype, 'message')?.get;

let prepareStackTraceDepth = 0;
let savedPrepareStackTrace: typeof Error.prepareStackTrace;

const withoutPrepareStackTrace = <T>(read: () => T): T => {
	if (prepareStackTraceDepth === 0) {
		savedPrepareStackTrace = Error.prepareStackTrace;
		Error.prepareStackTrace = undefined;
	}
	prepareStackTraceDepth += 1;
	try {
		return read();
	} finally {
		prepareStackTraceDepth -= 1;
		if (prepareStackTraceDepth === 0) Error.prepareStackTrace = savedPrepareStackTrace;
	}
};

const isDomException = (value: object): boolean => {
	try {
		return typeof DOMException !== 'undefined' && value instanceof DOMException;
	} catch {
		return false;
	}
};

const functionNameOf = (value: object): string => {
	const name = ownValue(value, 'name');
	if (typeof name === 'string' && name.length > 0) return name;
	return 'anonymous';
};

const errorNameOf = (value: object): string => {
	if (isDomException(value) && domExceptionNameGet) {
		try {
			const name = domExceptionNameGet.call(value);
			if (typeof name === 'string' && name.length > 0) return name;
		} catch {
			// Fall through to own/data properties.
		}
	}
	let current: object | null = value;
	while (current) {
		const name = ownValue(current, 'name');
		if (typeof name === 'string' && name.length > 0) return name;
		try {
			current = Object.getPrototypeOf(current);
		} catch {
			break;
		}
	}
	return 'Error';
};

const errorMessageOf = (value: object): unknown => {
	if (isDomException(value) && domExceptionMessageGet) {
		try {
			return domExceptionMessageGet.call(value);
		} catch {
			// Fall through to own/data properties.
		}
	}
	const message = ownValue(value, 'message');
	if (message !== NO_DATA) return message;
	if (!nativeErrorMessageGet) return undefined;
	try {
		return nativeErrorMessageGet.call(value);
	} catch {
		return undefined;
	}
};

const errorStackOf = (value: object): string | undefined =>
	withoutPrepareStackTrace(() => {
		const ownStack = ownValue(value, 'stack');
		if (typeof ownStack === 'string' && ownStack.length > 0) return ownStack;
		try {
			const getter = Object.getOwnPropertyDescriptor(value, 'stack')?.get;
			if (getter && nativeInstanceStackGet && getter === nativeInstanceStackGet) {
				const stack = getter.call(value);
				if (typeof stack === 'string' && stack.length > 0) return stack;
			}
		} catch {
			// Own accessor was not the shared V8 getter.
		}
		if (!nativeErrorStackGet) return undefined;
		try {
			const stack = nativeErrorStackGet.call(value);
			return typeof stack === 'string' && stack.length > 0 ? stack : undefined;
		} catch {
			return undefined;
		}
	});

const viewByteLength = (value: ArrayBufferView): number => {
	try {
		if (types.isDataView(value)) {
			return dataViewByteLengthGet ? dataViewByteLengthGet.call(value) : 0;
		}
		return typedArrayByteLengthGet ? typedArrayByteLengthGet.call(value) : 0;
	} catch {
		return 0;
	}
};

const typedArrayName = (value: object): string => {
	if (types.isUint8Array(value)) return 'Uint8Array';
	if (types.isUint8ClampedArray(value)) return 'Uint8ClampedArray';
	if (types.isInt8Array(value)) return 'Int8Array';
	if (types.isUint16Array(value)) return 'Uint16Array';
	if (types.isInt16Array(value)) return 'Int16Array';
	if (types.isUint32Array(value)) return 'Uint32Array';
	if (types.isInt32Array(value)) return 'Int32Array';
	if (types.isFloat32Array(value)) return 'Float32Array';
	if (types.isFloat64Array(value)) return 'Float64Array';
	if (types.isBigUint64Array(value)) return 'BigUint64Array';
	if (types.isBigInt64Array(value)) return 'BigInt64Array';
	return 'TypedArray';
};

const prototypeChainHasProxy = (value: object): boolean => {
	let current: object | null = value;
	for (let depth = 0; depth < 8; depth++) {
		try {
			current = Object.getPrototypeOf(current);
		} catch {
			return true;
		}
		if (!current) return false;
		if (types.isProxy(current)) return true;
	}
	return true;
};

const sampleBytes = (bytes: Uint8Array, max: number): number[] => {
	const length = Math.min(max, bytes.length);
	const sample = new Array<number>(length);
	for (let index = 0; index < length; index++) sample[index] = bytes[index] ?? 0;
	return sample;
};

const KEY_META_CAP = 1024;
const KEY_META_MAX_CHARS = 256;
type KeyMeta = { utf8Bytes: number };
const keyMetaCache = new Map<string, KeyMeta>();

const keyMeta = (key: string): KeyMeta => {
	const cached = keyMetaCache.get(key);
	if (cached) return cached;
	const meta: KeyMeta = { utf8Bytes: Buffer.byteLength(key, 'utf8') };
	if (key.length <= KEY_META_MAX_CHARS && keyMetaCache.size < KEY_META_CAP) {
		keyMetaCache.set(key, meta);
	}
	return meta;
};

const frozenRecord = (keys: string[], values: unknown[]): FrozenRecord => ({
	[FROZEN]: 'record',
	keys,
	values,
});

const ownEnumerableKeys = (
	value: object,
	maxKeys: number,
): { keys: string[]; truncated: boolean } => {
	const keys: string[] = [];
	let proto: object | null = null;
	try {
		proto = Object.getPrototypeOf(value);
	} catch {
		proto = null;
	}
	const protoIsProxy = proto !== null && types.isProxy(proto);
	try {
		for (const key in value) {
			if (protoIsProxy && !Object.hasOwn(value, key)) break;
			if (!Object.hasOwn(value, key)) continue;
			if (keys.length >= maxKeys) return { keys, truncated: true };
			keys.push(key);
		}
	} catch {
		return { keys, truncated: keys.length >= maxKeys };
	}
	return { keys, truncated: false };
};

const bufferByteLength = (value: Uint8Array): number => {
	try {
		return Buffer.byteLength(value);
	} catch {
		return 0;
	}
};

const stringEstimate = (value: string): number => NODE + 2 + Buffer.byteLength(value, 'utf8');

export const isFrozenAtom = (value: unknown): value is FrozenAtom =>
	typeof value === 'object' && value !== null && FROZEN in value;

export const isFrozenRecord = (value: unknown): value is FrozenRecord =>
	isFrozenAtom(value) && value[FROZEN] === 'record';

const isRetainedOverflowChild = (value: unknown): boolean => {
	if (isFrozenAtom(value)) {
		if (value[FROZEN] === 'truncated') return true;
		return (value[FROZEN] === 'Map' || value[FROZEN] === 'Set') && value.truncated === true;
	}
	if (!Array.isArray(value) || value.length === 0) return false;
	const last = value[value.length - 1];
	return isFrozenAtom(last) && last[FROZEN] === 'truncated';
};

const keepOverflowChild = (child: unknown, overflowedOnChild: boolean): boolean => {
	if (!overflowedOnChild) return true;
	if (child === undefined) return false;
	return isRetainedOverflowChild(child);
};

const BYTE_LIMIT = 'max_serialized_value_bytes';

export type ValueFreezeOptions = ExecutionRecorderOptions;

export const createValueFreezer = (options: ValueFreezeOptions = {}) => {
	const limits = compileFreezeLimits(options);
	const sharedPath = new Set<object>();
	let freezing = false;

	const add = (metrics: { estimatedBytes: number; oversize: boolean }, count: number) => {
		metrics.estimatedBytes += count;
		if (metrics.estimatedBytes > limits.maxSerializedValueBytes) metrics.oversize = true;
	};

	const freezeLeaf = (
		value: unknown,
		metrics: { visitedNodes: number; estimatedBytes: number; oversize: boolean },
	): unknown => {
		metrics.visitedNodes++;
		if (value === null) {
			add(metrics, 4);
			return null;
		}
		if (typeof value === 'boolean') {
			add(metrics, value ? 4 : 5);
			return value;
		}
		if (typeof value === 'number') {
			const kind = taggedNumberKind(value);
			if (kind) {
				add(metrics, NODE + 16);
				return atom(kind);
			}
			add(metrics, NODE + String(value).length);
			return value;
		}
		if (typeof value === 'string') {
			if (value.length <= limits.maxStringLength) {
				add(metrics, stringEstimate(value));
				return value;
			}
			const sliced = copyBoundedString(value.slice(0, limits.maxStringLength));
			add(metrics, NODE + stringEstimate(sliced) + 48);
			return atom('truncated', {
				reason: 'max_string_length',
				originalLength: value.length,
				value: sliced,
			});
		}
		if (typeof value === 'undefined') {
			add(metrics, NODE + 16);
			return atom('undefined');
		}
		if (typeof value === 'bigint') {
			const text = value.toString();
			add(metrics, NODE + stringEstimate(text));
			return atom('bigint', { value: text });
		}
		if (typeof value === 'symbol') {
			const text = String(value);
			add(metrics, NODE + stringEstimate(text));
			return atom('symbol', { value: text });
		}
		if (typeof value === 'function') {
			if (types.isProxy(value)) {
				add(metrics, NODE + 16);
				return atom('Proxy');
			}
			const name = functionNameOf(value);
			add(metrics, NODE + stringEstimate(name));
			return atom('function', { value: name });
		}
		add(metrics, NODE + 16);
		return atom('unserializable');
	};

	const freezeInner = (
		value: unknown,
		depth: number,
		path: Set<object>,
		metrics: { visitedNodes: number; estimatedBytes: number; oversize: boolean },
	): unknown => {
		if (metrics.oversize) return undefined;
		if (value === null || typeof value !== 'object') return freezeLeaf(value, metrics);
		metrics.visitedNodes++;

		if (path.has(value)) {
			add(metrics, NODE + 16);
			return atom('circular');
		}
		path.add(value);

		try {
			if (types.isProxy(value) || prototypeChainHasProxy(value)) {
				add(metrics, NODE + 16);
				return atom('Proxy');
			}
			if (types.isDate(value)) {
				const time = Date.prototype.getTime.call(value);
				const iso = Number.isFinite(time) ? new Date(time).toISOString() : 'Invalid Date';
				add(metrics, NODE + stringEstimate(iso));
				return atom('Date', { value: iso });
			}
			if (depth >= limits.maxDepth) {
				add(metrics, NODE + 32);
				return atom('truncated', { reason: 'max_depth' });
			}
			if (types.isNativeError(value) || isDomException(value)) {
				add(metrics, NODE + 32);
				const name = errorNameOf(value);
				add(metrics, stringEstimate(name));
				const message = freezeInner(errorMessageOf(value), depth + 1, path, metrics);
				const stack = errorStackOf(value);
				const extras: { code?: unknown; cause?: unknown; statusCode?: unknown } = {};
				for (const key of ['code', 'cause', 'statusCode'] as const) {
					const extra = ownValue(value, key);
					if (extra === NO_DATA) continue;
					extras[key] = freezeInner(extra, depth + 1, path, metrics);
				}
				return atom('Error', {
					name,
					message,
					...extras,
					...(stack ? { stack: freezeInner(stack, depth + 1, path, metrics) } : {}),
				});
			}
			if (Buffer.isBuffer(value)) {
				const byteLength = bufferByteLength(value);
				const slice = Buffer.prototype.subarray.call(value, 0, limits.maxStringLength);
				const base64 = Buffer.prototype.toString.call(slice, 'base64');
				add(metrics, NODE + stringEstimate(base64) + 24);
				return atom('Buffer', {
					byteLength,
					base64,
					...(byteLength > limits.maxStringLength ? { truncated: true } : {}),
				});
			}
			if (types.isPromise(value)) {
				add(metrics, NODE + 16);
				return atom('Promise');
			}
			if (types.isMap(value)) {
				add(metrics, NODE + 16);
				const entries: unknown[] = [];
				let counted = 0;
				const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, 'size')?.get;
				const size = mapSize ? mapSize.call(value) : 0;
				for (const mapKey of Map.prototype.keys.call(value)) {
					if (counted >= limits.maxArrayElements || metrics.oversize) break;
					const key = freezeInner(mapKey, depth + 1, path, metrics);
					if (!keepOverflowChild(key, metrics.oversize)) break;
					const mapValue = freezeInner(
						Map.prototype.get.call(value, mapKey),
						depth + 1,
						path,
						metrics,
					);
					if (!keepOverflowChild(mapValue, metrics.oversize)) break;
					entries.push([key, mapValue]);
					counted++;
				}
				const hitBytes = metrics.oversize && counted < Math.min(size, limits.maxArrayElements);
				const hitCount = size > limits.maxArrayElements;
				return atom('Map', {
					entries,
					...(hitBytes || hitCount
						? {
								truncated: true,
								reason: hitBytes ? BYTE_LIMIT : 'max_array_elements',
								originalLength: size,
							}
						: {}),
				});
			}
			if (types.isSet(value)) {
				add(metrics, NODE + 16);
				const values: unknown[] = [];
				let counted = 0;
				const setSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size')?.get;
				const size = setSize ? setSize.call(value) : 0;
				for (const item of Set.prototype.values.call(value)) {
					if (counted >= limits.maxArrayElements || metrics.oversize) break;
					const frozen = freezeInner(item, depth + 1, path, metrics);
					if (!keepOverflowChild(frozen, metrics.oversize)) break;
					values.push(frozen);
					counted++;
				}
				const hitBytes = metrics.oversize && counted < Math.min(size, limits.maxArrayElements);
				const hitCount = size > limits.maxArrayElements;
				return atom('Set', {
					values,
					...(hitBytes || hitCount
						? {
								truncated: true,
								reason: hitBytes ? BYTE_LIMIT : 'max_array_elements',
								originalLength: size,
							}
						: {}),
				});
			}
			if (Array.isArray(value)) {
				add(metrics, 2);
				const items: unknown[] = [];
				const maxItems =
					value.length > limits.maxArrayElements ? limits.maxArrayElements - 1 : value.length;
				for (let index = 0; index < maxItems; index++) {
					if (metrics.oversize) break;
					let descriptor: PropertyDescriptor | undefined;
					try {
						descriptor = Object.getOwnPropertyDescriptor(value, index);
					} catch {
						descriptor = undefined;
					}
					if (!descriptor) {
						add(metrics, NODE + 16);
						if (metrics.oversize) break;
						items.push(atom('hole'));
						continue;
					}
					if (!('value' in descriptor)) {
						add(metrics, NODE + 16);
						if (metrics.oversize) break;
						items.push(atom('accessor'));
						continue;
					}
					const frozen = freezeInner(descriptor.value, depth + 1, path, metrics);
					if (!keepOverflowChild(frozen, metrics.oversize)) break;
					items.push(frozen);
				}
				if (metrics.oversize && items.length < maxItems) {
					add(metrics, NODE + 32);
					items.push(
						atom('truncated', {
							reason: BYTE_LIMIT,
							originalLength: value.length,
						}),
					);
				} else if (value.length > limits.maxArrayElements) {
					add(metrics, NODE + 32);
					items.push(
						atom('truncated', {
							reason: 'max_array_elements',
							originalLength: value.length,
						}),
					);
				}
				if (items[0] === RASPUTIN_WIRE_TAG) {
					return atom('instance', { type: 'Array', value: { items } });
				}
				return items;
			}
			if (types.isTypedArray(value)) {
				const view = value as ArrayBufferView;
				const byteLength = viewByteLength(view);
				const sampleLimit = Math.min(32, limits.maxStringLength);
				let sample: number[] = [];
				try {
					const buffer = typedArrayBufferGet?.call(view) as ArrayBufferLike | undefined;
					const byteOffset = typedArrayByteOffsetGet?.call(view) as number | undefined;
					if (buffer) {
						const bytes = new Uint8Array(
							buffer,
							byteOffset ?? 0,
							Math.min(sampleLimit, byteLength),
						);
						sample = sampleBytes(bytes, sampleLimit);
					}
				} catch {
					sample = [];
				}
				const typeName = typedArrayName(value);
				add(metrics, NODE + stringEstimate(typeName) + 48);
				return atom('instance', {
					type: typeName,
					value: {
						byteLength,
						...(sample.length > 0 ? { sample } : {}),
						...(byteLength > sampleLimit ? { truncated: true } : {}),
					},
				});
			}
			if (types.isDataView(value)) {
				const view = value as DataView;
				const byteLength = viewByteLength(view);
				add(metrics, NODE + 32);
				return atom('instance', {
					type: 'DataView',
					value: { byteLength },
				});
			}
			if (types.isArrayBuffer(value) || types.isSharedArrayBuffer(value)) {
				const buffer = value as ArrayBufferLike;
				let byteLength = 0;
				try {
					byteLength = buffer.byteLength;
				} catch {
					byteLength = 0;
				}
				add(metrics, NODE + 32);
				return atom('instance', {
					type: types.isSharedArrayBuffer(value) ? 'SharedArrayBuffer' : 'ArrayBuffer',
					value: { byteLength },
				});
			}
			if (
				types.isStringObject(value) ||
				types.isNumberObject(value) ||
				types.isBooleanObject(value)
			) {
				try {
					if (types.isStringObject(value)) {
						return freezeInner(String.prototype.valueOf.call(value), depth, path, metrics);
					}
					if (types.isNumberObject(value)) {
						return freezeInner(Number.prototype.valueOf.call(value), depth, path, metrics);
					}
					return freezeInner(Boolean.prototype.valueOf.call(value), depth, path, metrics);
				} catch {
					return atom('unserializable');
				}
			}

			add(metrics, 2);
			const recordKeys: string[] = [];
			const recordValues: unknown[] = [];
			let typeName: string | undefined;
			let prototype: object | null = null;
			try {
				prototype = Object.getPrototypeOf(value);
			} catch {
				prototype = null;
			}
			if (prototype && types.isProxy(prototype)) {
				add(metrics, NODE + 16);
				return atom('instance', { type: 'Proxy', value: frozenRecord(recordKeys, recordValues) });
			}
			if (prototype && prototype !== Object.prototype) {
				typeName = 'instance';
				if (!types.isProxy(prototype)) {
					const ctor = ownValue(prototype, 'constructor');
					if (typeof ctor === 'function') {
						const name = functionNameOf(ctor);
						if (name && name !== 'anonymous') typeName = name;
					}
				}
				add(metrics, NODE + stringEstimate(typeName));
			}
			const { keys, truncated } = ownEnumerableKeys(value, limits.maxObjectKeys);
			const maxKeys = truncated ? Math.max(0, limits.maxObjectKeys - 1) : keys.length;
			let kept = 0;
			for (let index = 0; index < maxKeys; index++) {
				if (metrics.oversize) break;
				const key = keys[index];
				if (key === undefined) continue;
				add(metrics, NODE + 2 + keyMeta(key).utf8Bytes);
				if (metrics.oversize) break;
				const slot = ownValue(value, key);
				if (slot !== NO_DATA) {
					const frozen = freezeInner(slot, depth + 1, path, metrics);
					if (!keepOverflowChild(frozen, metrics.oversize)) break;
					recordKeys.push(key);
					recordValues.push(frozen);
					kept++;
				} else {
					add(metrics, NODE + 16);
					if (metrics.oversize) break;
					recordKeys.push(key);
					recordValues.push(atom('accessor'));
					kept++;
				}
			}
			const record = frozenRecord(recordKeys, recordValues);
			const hitBytes = metrics.oversize && kept < maxKeys;
			if (hitBytes || truncated) {
				return atom('instance', {
					type: typeName,
					value: record,
					truncated: true,
					reason: hitBytes ? BYTE_LIMIT : 'max_object_keys',
				});
			}
			if (typeName) return atom('instance', { type: typeName, value: record });
			return record;
		} catch (error) {
			add(metrics, NODE + 32);
			return atom('unserializable', {
				value: error instanceof Error ? error.message : undefined,
			});
		} finally {
			path.delete(value);
		}
	};

	const freeze = (value: unknown): FrozenSnapshot => {
		const snapshot: FrozenSnapshot = {
			value: undefined,
			estimatedBytes: 0,
			visitedNodes: 0,
			oversize: false,
		};
		if (value === null || typeof value !== 'object') {
			try {
				snapshot.value = freezeLeaf(value, snapshot);
				return snapshot;
			} catch {
				return {
					value: atom('unserializable'),
					estimatedBytes: NODE + 16,
					visitedNodes: Math.max(1, snapshot.visitedNodes),
					oversize: false,
				};
			}
		}
		const reentrant = freezing;
		const path = reentrant ? new Set<object>() : sharedPath;
		if (!reentrant) {
			freezing = true;
			if (sharedPath.size !== 0) sharedPath.clear();
		}
		try {
			snapshot.value = freezeInner(value, 0, path, snapshot);
			return snapshot;
		} catch {
			return {
				value: atom('unserializable'),
				estimatedBytes: NODE + 16,
				visitedNodes: Math.max(1, snapshot.visitedNodes),
				oversize: false,
			};
		} finally {
			if (path.size !== 0) path.clear();
			if (!reentrant) freezing = false;
		}
	};

	return { freeze, limits };
};
