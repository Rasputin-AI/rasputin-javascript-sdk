/**
 * Manifest hashes must not change because object keys were inserted in a different order. This
 * serializer sorts keys so the written fingerprint is stable.
 */
const sortedKeys = (value: Record<string, unknown>): string[] => Object.keys(value).sort();

export const canonicalJson = (value: unknown): string => {
	if (value === null) return 'null';
	switch (typeof value) {
		case 'boolean':
			return value ? 'true' : 'false';
		case 'number':
			if (!Number.isFinite(value)) return 'null';
			if (Object.is(value, -0)) return '0';
			return String(value);
		case 'string':
			return JSON.stringify(value);
		case 'undefined':
			return 'null';
		default:
			break;
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
	}
	if (typeof value === 'object') {
		const record = value as Record<string, unknown>;
		const fields = sortedKeys(record)
			.filter((key) => record[key] !== undefined)
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
		return `{${fields.join(',')}}`;
	}
	return 'null';
};
