/**
 * Browser-safe value capture.
 *
 * Verified-ordinary identities are walked through own data descriptors at
 * capture time. Untagged objects stay opaque. No getters, Proxy traps, `then`
 * observation, or inherited trust.
 *
 * Wide-object policy: objects call ownKeys once. Huge keysets stop after the
 * bounded walk and mark `wide_object`. Arrays walk index 0..cap via length.
 * Short arrays may call ownKeys once to notice extra or symbol keys; long
 * arrays do not. The ownKeys call itself is still O(n).
 */
export type CapturedValue =
	| {
			kind: 'primitive';
			value: string | number | boolean;
			originalLength?: number;
			truncated?: true;
			reason?: 'max_string_length';
	  }
	| { kind: 'null' }
	| { kind: 'undefined' }
	| { kind: 'hole' }
	| { kind: 'bigint'; value: string }
	| { kind: 'opaque'; jsType: string; array?: boolean }
	| { kind: 'accessor' }
	| { kind: 'circular' }
	| { kind: 'shared' }
	| {
			kind: 'struct';
			array?: boolean;
			entries: { key: string; value: CapturedValue }[];
			truncated?: true;
			reason?:
				| 'max_keys'
				| 'max_depth'
				| 'max_nodes'
				| 'max_bytes'
				| 'wide_object'
				| 'omitted_symbols'
				| 'omitted_extra_keys';
	  }
	| { kind: 'redacted' };

export const MAX_BROWSER_STRING_LENGTH = 500;
const MAX_ORDINARY_CAPTURE_DEPTH = 3;
const MAX_ORDINARY_KEYS = 30;
export const MAX_ORDINARY_ARRAY_ELEMENTS = 20;
const MAX_ORDINARY_NODES = 80;
const MAX_ORDINARY_BYTES = 8 * 1024;
export const MAX_OWN_KEYS_ENUMERATION = 256;

const REDACTED_SENTINEL = Symbol.for('rasputin.redacted.v1');

const copyBoundedString = (value: string): string => {
	if (value.length === 0) return value;
	const units = new Uint16Array(value.length);
	for (let index = 0; index < value.length; index += 1) units[index] = value.charCodeAt(index);
	let copied = '';
	const chunk = 8192;
	for (let index = 0; index < units.length; index += chunk) {
		copied += String.fromCharCode(...units.subarray(index, index + chunk));
	}
	return copied;
};

const ownKeys = Reflect.ownKeys;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const isArray = Array.isArray;

const verifiedOrdinary = new WeakSet<object>();
const wideOrdinary = new WeakSet<object>();

type WalkBudget = {
	nodes: number;
	bytes: number;
};

const safeArrayFlag = (value: object): boolean | undefined => {
	try {
		return isArray(value);
	} catch {
		return undefined;
	}
};

export const tagVerifiedOrdinary = (object: unknown): unknown => {
	if (object === null || typeof object !== 'object') return object;
	try {
		verifiedOrdinary.add(object);
	} catch {
		// WeakSet.add throws on revoked proxies.
	}
	return object;
};

export const isVerifiedOrdinary = (object: unknown): boolean => {
	if (object === null || typeof object !== 'object') return false;
	try {
		return verifiedOrdinary.has(object);
	} catch {
		return false;
	}
};

export const rememberKnownLiteral = (
	object: unknown,
	_keys?: unknown,
	_values?: unknown,
): unknown => tagVerifiedOrdinary(object);

export const passthroughKnownLiteral = (object: unknown): unknown => object;

const tagDescriptorChild = (
	object: object,
	key: PropertyKey,
	depth: number,
	nodes: { count: number },
): void => {
	let descriptor: PropertyDescriptor | undefined;
	try {
		descriptor = getOwnPropertyDescriptor(object, key);
	} catch {
		return;
	}
	if (!descriptor || descriptor.get !== undefined || descriptor.set !== undefined) return;
	if ('value' in descriptor) tagJsonTree(descriptor.value, depth + 1, nodes);
};

const tagJsonTree = (value: unknown, depth: number, nodes: { count: number }): void => {
	if (value === null || typeof value !== 'object') return;
	if (depth > MAX_ORDINARY_CAPTURE_DEPTH || nodes.count >= MAX_ORDINARY_NODES) return;
	if (isVerifiedOrdinary(value)) return;
	tagVerifiedOrdinary(value);
	nodes.count += 1;
	if (safeArrayFlag(value) === true) {
		let length = 0;
		try {
			const lengthDescriptor = getOwnPropertyDescriptor(value, 'length');
			if (lengthDescriptor && typeof lengthDescriptor.value === 'number') {
				length = lengthDescriptor.value;
			}
		} catch {
			return;
		}
		const limit = Math.min(Math.max(0, length), MAX_ORDINARY_ARRAY_ELEMENTS);
		for (let index = 0; index < limit; index += 1) {
			tagDescriptorChild(value, String(index), depth, nodes);
		}
		return;
	}
	let keys: PropertyKey[];
	try {
		keys = ownKeys(value);
	} catch {
		return;
	}
	if (keys.length > MAX_OWN_KEYS_ENUMERATION) {
		wideOrdinary.add(value);
		return;
	}
	const limit = Math.min(keys.length, MAX_ORDINARY_KEYS);
	for (let index = 0; index < limit; index += 1) {
		const key = keys[index];
		if (key === undefined || typeof key === 'symbol') continue;
		tagDescriptorChild(value, key, depth, nodes);
	}
};

export const tagJsonParseResult = (value: unknown): unknown => {
	tagJsonTree(value, 0, { count: 0 });
	return value;
};

const addBytes = (budget: WalkBudget, amount: number) => {
	budget.bytes += amount;
};

const budgetOverflowReason = (budget: WalkBudget): 'max_nodes' | 'max_bytes' =>
	budget.bytes >= MAX_ORDINARY_BYTES ? 'max_bytes' : 'max_nodes';

const captureValueAt = (
	value: unknown,
	depth: number,
	path: WeakSet<object>,
	seen: WeakSet<object>,
	budget: WalkBudget,
): CapturedValue => {
	try {
		if (value === REDACTED_SENTINEL) return { kind: 'redacted' };
		if (value === null) return { kind: 'null' };
		if (typeof value === 'undefined') return { kind: 'undefined' };
		if (typeof value === 'string') {
			if (value.length > MAX_BROWSER_STRING_LENGTH) {
				addBytes(budget, 24 + MAX_BROWSER_STRING_LENGTH);
				return {
					kind: 'primitive',
					value: copyBoundedString(value.slice(0, MAX_BROWSER_STRING_LENGTH)),
					originalLength: value.length,
					truncated: true,
					reason: 'max_string_length',
				};
			}
			addBytes(budget, 24 + value.length);
			return { kind: 'primitive', value };
		}
		if (typeof value === 'number' || typeof value === 'boolean') {
			addBytes(budget, 32);
			return { kind: 'primitive', value };
		}
		if (typeof value === 'bigint') {
			const text = value.toString();
			addBytes(budget, 24 + text.length);
			return { kind: 'bigint', value: text };
		}
		if (typeof value === 'symbol') return { kind: 'opaque', jsType: 'symbol' };
		if (typeof value === 'function') return { kind: 'opaque', jsType: 'function' };
		if (typeof value !== 'object') return { kind: 'opaque', jsType: typeof value };
		if (path.has(value)) return { kind: 'circular' };
		if (seen.has(value)) return { kind: 'shared' };
		if (verifiedOrdinary.has(value)) {
			if (wideOrdinary.has(value)) {
				return { kind: 'struct', entries: [], truncated: true, reason: 'wide_object' };
			}
			return walkOrdinary(value, depth, path, seen, budget);
		}
		const array = safeArrayFlag(value);
		addBytes(budget, 32);
		return array === undefined
			? { kind: 'opaque', jsType: 'object' }
			: { kind: 'opaque', jsType: 'object', array };
	} catch {
		return { kind: 'opaque', jsType: 'object' };
	}
};

const walkOrdinary = (
	value: object,
	depth: number,
	path: WeakSet<object>,
	seen: WeakSet<object>,
	budget: WalkBudget,
): CapturedValue => {
	if (budget.nodes >= MAX_ORDINARY_NODES) {
		return { kind: 'struct', entries: [], truncated: true, reason: 'max_nodes' };
	}
	if (budget.bytes >= MAX_ORDINARY_BYTES) {
		return { kind: 'struct', entries: [], truncated: true, reason: 'max_bytes' };
	}
	if (depth >= MAX_ORDINARY_CAPTURE_DEPTH) {
		return { kind: 'struct', entries: [], truncated: true, reason: 'max_depth' };
	}
	path.add(value);
	seen.add(value);
	budget.nodes += 1;
	addBytes(budget, 24);

	const array = safeArrayFlag(value) === true;
	if (array) {
		const captured = walkOrdinaryArray(value, depth, path, seen, budget);
		path.delete(value);
		return captured;
	}

	let keys: PropertyKey[];
	try {
		keys = ownKeys(value);
	} catch {
		path.delete(value);
		return { kind: 'opaque', jsType: 'object' };
	}
	if (keys.length > MAX_OWN_KEYS_ENUMERATION) {
		path.delete(value);
		return { kind: 'struct', entries: [], truncated: true, reason: 'wide_object' };
	}
	const overKeyCap = keys.length > MAX_ORDINARY_KEYS;
	const limit = Math.min(keys.length, MAX_ORDINARY_KEYS);
	const entries: { key: string; value: CapturedValue }[] = [];
	let skippedSymbols = false;
	for (let index = 0; index < limit; index += 1) {
		if (budget.nodes >= MAX_ORDINARY_NODES || budget.bytes >= MAX_ORDINARY_BYTES) {
			path.delete(value);
			return { kind: 'struct', entries, truncated: true, reason: budgetOverflowReason(budget) };
		}
		const key = keys[index];
		if (key === undefined) continue;
		if (typeof key === 'symbol') {
			skippedSymbols = true;
			continue;
		}
		const text = String(key);
		addBytes(budget, 8 + text.length);
		entries.push({
			key: text,
			value: captureDescriptorValue(value, key, depth, path, seen, budget),
		});
	}
	if (!skippedSymbols) {
		for (let index = limit; index < keys.length; index += 1) {
			if (typeof keys[index] === 'symbol') {
				skippedSymbols = true;
				break;
			}
		}
	}
	path.delete(value);
	const truncated = overKeyCap || skippedSymbols;
	const reason = overKeyCap ? ('max_keys' as const) : ('omitted_symbols' as const);
	return {
		kind: 'struct',
		entries,
		...(truncated ? { truncated: true as const, reason } : {}),
	};
};

const walkOrdinaryArray = (
	value: object,
	depth: number,
	path: WeakSet<object>,
	seen: WeakSet<object>,
	budget: WalkBudget,
): CapturedValue => {
	let length = 0;
	try {
		const lengthDescriptor = getOwnPropertyDescriptor(value, 'length');
		if (lengthDescriptor && typeof lengthDescriptor.value === 'number') {
			length = lengthDescriptor.value;
		}
	} catch {
		return { kind: 'opaque', jsType: 'object', array: true };
	}
	const truncatedByLength = length > MAX_ORDINARY_ARRAY_ELEMENTS;
	const limit = Math.min(Math.max(0, length), MAX_ORDINARY_ARRAY_ELEMENTS);
	const entries: { key: string; value: CapturedValue }[] = [];
	for (let index = 0; index < limit; index += 1) {
		if (budget.nodes >= MAX_ORDINARY_NODES || budget.bytes >= MAX_ORDINARY_BYTES) {
			return {
				kind: 'struct',
				array: true,
				entries,
				truncated: true,
				reason: budgetOverflowReason(budget),
			};
		}
		const key = String(index);
		addBytes(budget, 8 + key.length);
		entries.push({
			key,
			value: captureDescriptorValue(value, key, depth, path, seen, budget, 'hole'),
		});
	}
	let omittedExtraKeys = false;
	if (!truncatedByLength && length <= MAX_ORDINARY_ARRAY_ELEMENTS) {
		try {
			const keys = ownKeys(value);
			for (const key of keys) {
				if (key === 'length') continue;
				if (typeof key === 'symbol') {
					omittedExtraKeys = true;
					break;
				}
				if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length) {
					omittedExtraKeys = true;
					break;
				}
			}
		} catch {
			omittedExtraKeys = true;
		}
	}
	const truncated = truncatedByLength || omittedExtraKeys;
	const reason = truncatedByLength ? ('max_keys' as const) : ('omitted_extra_keys' as const);
	return {
		kind: 'struct',
		array: true,
		entries,
		...(truncated ? { truncated: true as const, reason } : {}),
	};
};

const captureDescriptorValue = (
	object: object,
	key: PropertyKey,
	depth: number,
	path: WeakSet<object>,
	seen: WeakSet<object>,
	budget: WalkBudget,
	absent: 'undefined' | 'hole' = 'undefined',
): CapturedValue => {
	let descriptor: PropertyDescriptor | undefined;
	try {
		descriptor = getOwnPropertyDescriptor(object, key);
	} catch {
		return { kind: 'opaque', jsType: 'object' };
	}
	if (!descriptor) return { kind: absent };
	if (descriptor.get !== undefined || descriptor.set !== undefined) return { kind: 'accessor' };
	if (!('value' in descriptor)) return { kind: absent };
	return captureValueAt(descriptor.value, depth + 1, path, seen, budget);
};

export const captureValue = (value: unknown): CapturedValue =>
	captureValueAt(value, 0, new WeakSet<object>(), new WeakSet<object>(), { nodes: 0, bytes: 0 });

export const estimateCapturedBytes = (value: CapturedValue): number => {
	if (value.kind === 'primitive' && typeof value.value === 'string') {
		return 24 + value.value.length;
	}
	if (value.kind === 'bigint') return 24 + value.value.length;
	if (value.kind === 'struct') {
		return (
			24 +
			value.entries.reduce(
				(sum, entry) => sum + 8 + entry.key.length + estimateCapturedBytes(entry.value),
				0,
			)
		);
	}
	return 32;
};
