/**
 * Key-based redaction only. Secrets embedded in ordinary non-sensitive string
 * values (connection strings, JSON blobs, log lines) are not scanned.
 */
const DEFAULT_SENSITIVE_PROPERTY_NAMES: readonly string[] = [
	'password',
	'passwd',
	'pwd',
	'passphrase',
	'token',
	'accesstoken',
	'refreshtoken',
	'sessiontoken',
	'authorization',
	'auth',
	'bearer',
	'cookie',
	'cookies',
	'signedcookies',
	'setcookie',
	'secret',
	'secrets',
	'clientsecret',
	'apikey',
	'xapikey',
	'credential',
	'credentials',
	'privatekey',
	'privkey',
	'pem',
	'jwt',
	'otp',
	'totp',
	'pin',
	'mfacode',
	'sessionid',
	'sid',
	'databaseurl',
	'connectionstring',
	'dsn',
	'mongouri',
	'redisurl',
	'signingkey',
	'encryptionkey',
	'cvv',
	'cvc',
	'cardnumber',
	'ssn',
	'creditcard',
	'securitycode',
	'twofactorcode',
	'masterkey',
	'servicerolekey',
	'stripekey',
	'rawheaders',
];

const DEFAULT_SENSITIVE_PROPERTY_NAME_SET = new Set(DEFAULT_SENSITIVE_PROPERTY_NAMES);

const SENSITIVE_SEGMENTS = new Set([
	'password',
	'passwd',
	'pwd',
	'passphrase',
	'token',
	'secret',
	'cookie',
	'cookies',
	'authorization',
	'auth',
	'bearer',
	'credential',
	'credentials',
	'jwt',
	'otp',
	'totp',
	'pin',
	'sid',
	'dsn',
	'pem',
	'privkey',
	'cvv',
	'cvc',
	'ssn',
	'secrets',
]);

const SENSITIVE_SUFFIXES = [
	'password',
	'passwd',
	'token',
	'secret',
	'apikey',
	'privatekey',
	'credential',
	'credentials',
	'cookie',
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

const segmentsOf = (key: string): string[] => {
	const segments: string[] = [];
	let current = '';
	for (let index = 0; index < key.length; index++) {
		const char = key[index] ?? '';
		const code = key.charCodeAt(index);
		if (code === 45 || code === 46 || code === 95) {
			if (current) segments.push(current.toLowerCase());
			current = '';
			continue;
		}
		if (current && code >= 65 && code <= 90) {
			const prev = current.charCodeAt(current.length - 1);
			const prevIsLower = prev >= 97 && prev <= 122;
			const next = key.charCodeAt(index + 1);
			const nextIsLower = next >= 97 && next <= 122;
			if (prevIsLower || nextIsLower) {
				segments.push(current.toLowerCase());
				current = char;
				continue;
			}
		}
		current += char;
	}
	if (current) segments.push(current.toLowerCase());
	return segments;
};

const adjacentPairsSensitive = (left: string, right: string): boolean =>
	(left === 'api' && right === 'key') ||
	(left === 'private' && right === 'key') ||
	(left === 'client' && right === 'secret') ||
	(left === 'set' && right === 'cookie') ||
	(left === 'database' && right === 'url') ||
	(left === 'connection' && right === 'string') ||
	(left === 'mongo' && (right === 'uri' || right === 'url')) ||
	(left === 'mongodb' && (right === 'uri' || right === 'url')) ||
	(left === 'redis' && (right === 'uri' || right === 'url')) ||
	(left === 'postgres' && (right === 'uri' || right === 'url')) ||
	(left === 'database' && right === 'uri') ||
	(left === 'signing' && right === 'key') ||
	(left === 'master' && right === 'key') ||
	(left === 'stripe' && right === 'key') ||
	(left === 'service' && right === 'role') ||
	(left === 'security' && right === 'code') ||
	(left === 'two' && right === 'factor') ||
	(left === 'encryption' && right === 'key') ||
	(left === 'session' && (right === 'id' || right === 'key' || right === 'token')) ||
	(left === 'card' && right === 'number') ||
	(left === 'mfa' && right === 'code');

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
		if (form.includes('apikey') || form.includes('xapikey')) return true;
	}
	const segments = segmentsOf(key).map((segment) => stripTrailingDigits(segment) || segment);
	for (const segment of segments) {
		if (SENSITIVE_SEGMENTS.has(segment)) return true;
	}
	for (let index = 0; index < segments.length - 1; index++) {
		const left = segments[index];
		const right = segments[index + 1];
		if (left && right && adjacentPairsSensitive(left, right)) return true;
	}
	return false;
};
