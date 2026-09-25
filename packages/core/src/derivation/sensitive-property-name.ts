/**
 * SDK key redaction is only for names that are the secret itself.
 * Ambiguous names (token, apiKey, isTokenExpired) are left for ingest Jev.
 */
const DEFAULT_SENSITIVE_PROPERTY_NAMES: readonly string[] = [
	'password',
	'passwd',
	'pwd',
	'passphrase',
	'cookie',
	'cookies',
	'signedcookies',
	'setcookie',
	'secret',
	'secrets',
	'clientsecret',
	'authorization',
	'proxyauthorization',
	'bearer',
];

const DEFAULT_SENSITIVE_PROPERTY_NAME_SET = new Set(DEFAULT_SENSITIVE_PROPERTY_NAMES);

const SENSITIVE_SUFFIXES = [
	'password',
	'passwd',
	'passphrase',
	'pwd',
	'cookie',
	'cookies',
] as const;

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

export const defaultSensitivePropertyNames = (): ReadonlySet<string> =>
	DEFAULT_SENSITIVE_PROPERTY_NAME_SET;

export const propertyNameIsSensitive = (key: string): boolean => {
	const compacted = compactKey(key);
	const compactForms = [compacted, stripTrailingDigits(compacted)].filter(
		(value, index, values) => value.length > 0 && values.indexOf(value) === index,
	);
	for (const form of compactForms) {
		if (DEFAULT_SENSITIVE_PROPERTY_NAME_SET.has(form)) return true;
		for (const suffix of SENSITIVE_SUFFIXES) {
			if (form.endsWith(suffix)) return true;
		}
	}
	return false;
};
