import { defaultSensitivePropertyNames, propertyNameIsSensitive } from '@rasputin-ai/core';

const compactKey = (key: string): string => {
	let compacted = '';
	for (let index = 0; index < key.length; index++) {
		const code = key.charCodeAt(index);
		if (code === 45 || code === 46 || code === 95) continue;
		compacted += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : key[index];
	}
	return compacted;
};

const stripTrailingDigits = (value: string): string => {
	let end = value.length;
	while (end > 0) {
		const code = value.charCodeAt(end - 1);
		if (code < 48 || code > 57) break;
		end--;
	}
	return end === 0 ? value : value.slice(0, end);
};

const normalizeKey = (key: string): string => stripTrailingDigits(compactKey(key));

export const compileRedactKeys = (extra: readonly string[] | undefined): ReadonlySet<string> => {
	if (!extra?.length) return defaultSensitivePropertyNames();
	return new Set([...defaultSensitivePropertyNames(), ...extra.map(normalizeKey)]);
};

export const keyIsRedacted = (key: string, redactKeys: ReadonlySet<string>): boolean => {
	if (propertyNameIsSensitive(key)) return true;
	if (redactKeys.has(key)) return true;
	const compacted = compactKey(key);
	if (redactKeys.has(compacted)) return true;
	return redactKeys.has(stripTrailingDigits(compacted));
};

export const propertyNameIsRedacted = (key: string): boolean => propertyNameIsSensitive(key);
