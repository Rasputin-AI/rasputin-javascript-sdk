/**
 * Error-time walk over an already-frozen snapshot. No getters, proxies, or live
 * application objects remain, so this can emit wire JSON and count bytes once.
 */
import { Buffer } from 'node:buffer';

import { RASPUTIN_REDACTED } from '@rasputin-ai/core';
import {
	FROZEN,
	type FrozenAtom,
	type FrozenRecord,
	isFrozenAtom,
	isFrozenRecord,
} from './value-freeze';

const typeMarker = (type: string, value?: unknown) => ({
	__rasputin_type: type,
	...(value === undefined ? {} : { value }),
});

const truncation = (reason: string, extra: Record<string, unknown> = {}) => ({
	__rasputin_truncated: true,
	__reason: reason,
	...extra,
});

const taggedNumber = (value: number): { __rasputin_type: string } | undefined => {
	if (Number.isNaN(value)) return { __rasputin_type: 'NaN' };
	if (value === Infinity) return { __rasputin_type: 'Infinity' };
	if (value === -Infinity) return { __rasputin_type: '-Infinity' };
	if (Object.is(value, -0)) return { __rasputin_type: '-0' };
	return undefined;
};

const jsonStringUtf8Bytes = (value: string): number => {
	let bytes = 2;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code === 34 || code === 92) {
			bytes += 2;
			continue;
		}
		if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
			bytes += 2;
			continue;
		}
		if (code < 32) {
			bytes += 6;
			continue;
		}
		if (code < 128) {
			bytes += 1;
			continue;
		}
		if (code < 0x800) {
			bytes += 2;
			continue;
		}
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (index + 1 < value.length && next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				index++;
				continue;
			}
			bytes += 6;
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) {
			bytes += 6;
			continue;
		}
		bytes += 3;
	}
	return bytes;
};

const ownData = (value: object, key: PropertyKey): unknown => {
	try {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor && 'value' in descriptor) return descriptor.value;
		return undefined;
	} catch {
		return undefined;
	}
};

export const jsonLiteralUtf8Bytes = (value: unknown): number => {
	if (value === null) return 4;
	switch (typeof value) {
		case 'boolean':
			return value ? 4 : 5;
		case 'number': {
			const tagged = taggedNumber(value);
			if (tagged) return jsonLiteralUtf8Bytes(tagged);
			return String(value).length;
		}
		case 'string':
			return jsonStringUtf8Bytes(value);
		case 'object': {
			if (isFrozenAtom(value)) return jsonLiteralUtf8Bytes(encodeFrozen(value));
			if (Array.isArray(value)) {
				let bytes = 2;
				for (let index = 0; index < value.length; index++) {
					if (index > 0) bytes += 1;
					bytes += jsonLiteralUtf8Bytes(ownData(value, index));
				}
				return bytes;
			}
			const record = value as Record<string, unknown>;
			let bytes = 2;
			let first = true;
			for (const key of Object.keys(record)) {
				if (!first) bytes += 1;
				first = false;
				bytes += jsonStringUtf8Bytes(key) + 1;
				bytes += jsonLiteralUtf8Bytes(ownData(record, key));
			}
			return bytes;
		}
		default:
			return Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8');
	}
};

const BUILTIN_INSTANCE_TYPES = new Set([
	'Uint8Array',
	'Uint8ClampedArray',
	'Int8Array',
	'Uint16Array',
	'Int16Array',
	'Uint32Array',
	'Int32Array',
	'Float32Array',
	'Float64Array',
	'BigUint64Array',
	'BigInt64Array',
	'TypedArray',
	'ArrayBuffer',
	'SharedArrayBuffer',
	'DataView',
	'Proxy',
]);

const RESERVED_WIRE_KEYS = new Set([
	'__proto__',
	'__rasputin_type',
	'__rasputin_truncated',
	'__rasputin_fields',
	'__reason',
	'__original_length',
	'__serialized_bytes',
]);

const encodePlainObject = (value: object): Record<string, unknown> => {
	const record = value as Record<string, unknown>;
	if (typeof record.__rasputin_type === 'string') {
		const encoded = Object.create(null) as Record<string, unknown>;
		for (const key of Object.keys(record)) {
			if (key === '__proto__') continue;
			encoded[key] = encodeFrozen(record[key]);
		}
		encoded.__rasputin_type = record.__rasputin_type;
		return encoded;
	}
	const encoded = Object.create(null) as Record<string, unknown>;
	const escaped: Array<{ name: string; value: unknown }> = [];
	for (const key of Object.keys(record)) {
		const encodedValue = encodeFrozen(record[key]);
		if (key === '__proto__' || RESERVED_WIRE_KEYS.has(key) || key.startsWith('__rasputin_')) {
			if (key === '__rasputin_fields') {
				encoded.__rasputin_fields = encodedValue;
				continue;
			}
			escaped.push({ name: key, value: encodedValue });
		} else {
			encoded[key] = encodedValue;
		}
	}
	if (escaped.length > 0) {
		const existing = Array.isArray(encoded.__rasputin_fields)
			? (encoded.__rasputin_fields as Array<{ name: string; value: unknown }>)
			: [];
		encoded.__rasputin_fields = [...existing, ...escaped];
	}
	return encoded;
};

const encodeRecord = (record: FrozenRecord): Record<string, unknown> => {
	const encoded = Object.create(null) as Record<string, unknown>;
	const escaped: Array<{ name: string; value: unknown }> = [];
	let fieldsAssigned = false;
	const keys = record.keys;
	const values = record.values;
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index];
		if (key === undefined) continue;
		const encodedValue = encodeFrozen(values[index]);
		if (key === '__proto__' || RESERVED_WIRE_KEYS.has(key) || key.startsWith('__rasputin_')) {
			if (!fieldsAssigned) {
				encoded.__rasputin_fields = escaped;
				fieldsAssigned = true;
			}
			escaped.push({ name: key, value: encodedValue });
			continue;
		}
		encoded[key] = encodedValue;
	}
	return encoded;
};

const encodeAtom = (frozen: FrozenAtom): unknown => {
	const kind = frozen[FROZEN];
	switch (kind) {
		case 'undefined':
		case 'NaN':
		case 'Infinity':
		case '-Infinity':
		case '-0':
		case 'Proxy':
		case 'circular':
		case 'Promise':
		case 'accessor':
		case 'hole':
			return typeMarker(kind);
		case 'bigint':
		case 'symbol':
		case 'function':
		case 'Date':
			return typeMarker(kind, encodeFrozen(frozen.value));
		case 'unserializable':
			return frozen.value === undefined
				? typeMarker('unserializable')
				: typeMarker('unserializable', encodeFrozen(frozen.value));
		case 'Error': {
			const encoded: Record<string, unknown> = {
				__rasputin_type: 'Error',
				name: frozen.name,
				message: encodeFrozen(frozen.message),
			};
			if (frozen.stack !== undefined) encoded.stack = encodeFrozen(frozen.stack);
			if (frozen.code !== undefined) encoded.code = encodeFrozen(frozen.code);
			if (frozen.cause !== undefined) encoded.cause = encodeFrozen(frozen.cause);
			if (frozen.statusCode !== undefined) encoded.statusCode = encodeFrozen(frozen.statusCode);
			return encoded;
		}
		case 'Buffer':
			return typeMarker('Buffer', {
				byteLength: frozen.byteLength,
				base64: frozen.base64,
				...(frozen.truncated ? { __rasputin_truncated: true } : {}),
			});
		case 'Map': {
			const encoded: Record<string, unknown> = {
				__rasputin_type: 'Map',
				entries: encodeFrozen(frozen.entries),
			};
			if (frozen.truncated) {
				encoded.__rasputin_truncated = true;
				encoded.__reason = frozen.reason;
				encoded.__original_length = frozen.originalLength;
			}
			return encoded;
		}
		case 'Set': {
			const encoded: Record<string, unknown> = {
				__rasputin_type: 'Set',
				values: encodeFrozen(frozen.values),
			};
			if (frozen.truncated) {
				encoded.__rasputin_truncated = true;
				encoded.__reason = frozen.reason;
				encoded.__original_length = frozen.originalLength;
			}
			return encoded;
		}
		case 'truncated':
			return truncation(frozen.reason ?? 'max_depth', {
				...(frozen.originalLength === undefined
					? {}
					: { __original_length: frozen.originalLength }),
				...(frozen.serializedBytes === undefined
					? {}
					: { __serialized_bytes: frozen.serializedBytes }),
				...(frozen.value === undefined ? {} : { value: encodeFrozen(frozen.value) }),
			});
		case 'record':
			return encodeRecord(frozen as FrozenRecord);
		case 'instance': {
			const fields = encodeFrozen(frozen.value);
			const encoded = Object.create(null) as Record<string, unknown>;
			if (typeof fields === 'object' && fields !== null && !Array.isArray(fields)) {
				for (const key of Object.keys(fields)) {
					encoded[key] = (fields as Record<string, unknown>)[key];
				}
			}
			if (frozen.type && BUILTIN_INSTANCE_TYPES.has(frozen.type)) {
				encoded.__rasputin_type = frozen.type;
			} else if (frozen.type) {
				encoded.__rasputin_type = 'instance';
				encoded.__rasputin_class = frozen.type;
			} else if (!frozen.truncated) {
				encoded.__rasputin_type = 'instance';
			}
			if (frozen.truncated) {
				encoded.__rasputin_truncated = true;
				encoded.__reason = frozen.reason;
				if (frozen.originalLength !== undefined) encoded.__original_length = frozen.originalLength;
			}
			return encoded;
		}
		default:
			return typeMarker('unserializable');
	}
};

export const encodeFrozen = (value: unknown): unknown => {
	if (value === RASPUTIN_REDACTED) return RASPUTIN_REDACTED;
	if (isFrozenRecord(value)) return encodeRecord(value);
	if (isFrozenAtom(value)) return encodeAtom(value);
	if (Array.isArray(value)) {
		const items = new Array(value.length);
		for (let index = 0; index < value.length; index++) {
			items[index] = encodeFrozen(value[index]);
		}
		return items;
	}
	if (typeof value === 'object' && value !== null) {
		return encodePlainObject(value);
	}
	return value;
};

const isByteBudgetStub = (encoded: unknown): boolean => {
	if (typeof encoded !== 'object' || encoded === null || Array.isArray(encoded)) return false;
	const record = encoded as Record<string, unknown>;
	if (record.__rasputin_truncated !== true || record.__reason !== 'max_serialized_value_bytes') {
		return false;
	}
	return Object.keys(record).every((key) => key.startsWith('__'));
};

export const encodeFrozenWithBytes = (
	frozen: unknown,
	visitedNodes: number,
	maxSerializedValueBytes: number,
): { value: unknown; bytes: number; visitedNodes: number } => {
	const encoded = encodeFrozen(frozen);
	const bytes = jsonLiteralUtf8Bytes(encoded);
	if (!isByteBudgetStub(encoded) && bytes > maxSerializedValueBytes) {
		const bounded = truncation('max_serialized_value_bytes', { __serialized_bytes: bytes });
		return { value: bounded, bytes: jsonLiteralUtf8Bytes(bounded), visitedNodes };
	}
	return { value: encoded, bytes, visitedNodes };
};
