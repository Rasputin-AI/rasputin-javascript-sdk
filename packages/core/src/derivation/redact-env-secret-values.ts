/**
 * Startup-only exact matching of likely process.env secrets. Needles are built
 * once; the hot path is length-reject + native indexOf, never a regex.
 */
import { RASPUTIN_REDACTED } from './rasputin-redacted';
import { propertyNameIsSensitive } from './sensitive-property-name';

type EnvSecretMatcher = {
	redact: (text: string) => string;
	needleCount: number;
};

const MIN_ENV_SECRET_LENGTH = 6;

export const MAX_ENV_SECRET_NEEDLE_LENGTH = 512;

// AUTH_MODE=production and similar; shorter words are already dropped by MIN_ENV_SECRET_LENGTH.
const COMMON_CONFIG_VALUES = new Set([
	'enabled',
	'disabled',
	'production',
	'development',
	'staging',
	'testing',
	'localhost',
	'undefined',
]);

const identityMatcher: EnvSecretMatcher = {
	redact: (text) => text,
	needleCount: 0,
};

const envKeyLooksSensitive = (key: string): boolean => {
	if (propertyNameIsSensitive(key)) return true;
	// Env var names are conventionally the secret; object-key policy is stricter.
	const compact = key.replace(/[-._]/g, '').toLowerCase();
	return (
		compact.includes('accesskey') ||
		compact.includes('apikey') ||
		compact.endsWith('secret') ||
		compact.endsWith('token') ||
		compact.includes('privatekey')
	);
};

const isCollectableSecretValue = (value: string): boolean =>
	value.length >= MIN_ENV_SECRET_LENGTH && !COMMON_CONFIG_VALUES.has(value.toLowerCase());

const looksLikeUrl = (value: string): boolean => {
	const schemeEnd = value.indexOf('://');
	return schemeEnd > 0 && schemeEnd < 32;
};

const urlUserinfo = (
	value: string,
): { password: string; encodedPassword: string; userinfo: string } | undefined => {
	const schemeEnd = value.indexOf('://');
	if (schemeEnd <= 0) return undefined;
	const rest = value.slice(schemeEnd + 3);
	let authorityEnd = rest.length;
	for (const marker of ['/', '?', '#']) {
		const at = rest.indexOf(marker);
		if (at >= 0 && at < authorityEnd) authorityEnd = at;
	}
	const authority = rest.slice(0, authorityEnd);
	const userinfoEnd = authority.lastIndexOf('@');
	if (userinfoEnd < 0) return undefined;
	const userinfo = authority.slice(0, userinfoEnd);
	if (!userinfo) return undefined;
	const colon = userinfo.indexOf(':');
	const encodedPassword = colon < 0 ? '' : userinfo.slice(colon + 1);
	if (!encodedPassword) return undefined;
	let password = encodedPassword;
	try {
		password = decodeURIComponent(encodedPassword.replace(/\+/g, ' '));
	} catch {
		password = encodedPassword;
	}
	return { password, encodedPassword, userinfo };
};

const querySecretValues = (value: string): string[] => {
	const queryAt = value.indexOf('?');
	if (queryAt < 0) return [];
	const hashAt = value.indexOf('#', queryAt + 1);
	const query = hashAt < 0 ? value.slice(queryAt + 1) : value.slice(queryAt + 1, hashAt);
	if (!query.includes('=')) return [];
	const found: string[] = [];
	const parts = query.split('&');
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index];
		if (!part) continue;
		const equals = part.indexOf('=');
		if (equals <= 0) continue;
		const rawKey = part.slice(0, equals);
		let key = rawKey;
		try {
			key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
		} catch {
			key = rawKey;
		}
		if (!propertyNameIsSensitive(key) && !propertyNameIsSensitive(rawKey)) continue;
		const rawValue = part.slice(equals + 1);
		if (!rawValue) continue;
		found.push(rawValue);
		try {
			const decoded = decodeURIComponent(rawValue.replace(/\+/g, ' '));
			if (decoded !== rawValue) found.push(decoded);
		} catch {}
	}
	return found;
};

const addNeedle = (needles: Set<string>, value: string) => {
	if (value.length < MIN_ENV_SECRET_LENGTH) return;
	needles.add(
		value.length > MAX_ENV_SECRET_NEEDLE_LENGTH
			? value.slice(0, MAX_ENV_SECRET_NEEDLE_LENGTH)
			: value,
	);
};

const addWithRepresentations = (needles: Set<string>, value: string) => {
	addNeedle(needles, value);
	if (value.length > MAX_ENV_SECRET_NEEDLE_LENGTH) return;
	try {
		const encoded = encodeURIComponent(value);
		if (encoded !== value) addNeedle(needles, encoded);
		const plus = encoded.replace(/%20/g, '+');
		if (plus !== encoded) addNeedle(needles, plus);
	} catch {
		// Lone surrogates are not secrets we can encode safely.
	}
	try {
		const jsonEscaped = JSON.stringify(value).slice(1, -1);
		if (jsonEscaped !== value) addNeedle(needles, jsonEscaped);
	} catch {
		// Invalid string for JSON — keep the raw needle only.
	}
};

export const collectEnvSecretValues = (env: NodeJS.ProcessEnv = process.env): string[] => {
	const needles = new Set<string>();
	let keys: string[];
	try {
		keys = Object.keys(env);
	} catch {
		return [];
	}
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index];
		// `pwd` is a password synonym, but Unix PWD is the working directory.
		if (!key || key === 'PWD') continue;
		let value: string | undefined;
		try {
			value = env[key];
		} catch {
			continue;
		}
		if (typeof value !== 'string' || value.length === 0) continue;

		try {
			const userinfo = urlUserinfo(value);
			if (userinfo) {
				addWithRepresentations(needles, userinfo.password);
				if (userinfo.encodedPassword !== userinfo.password) {
					addWithRepresentations(needles, userinfo.encodedPassword);
				}
				if (userinfo.userinfo.length >= MIN_ENV_SECRET_LENGTH) {
					addWithRepresentations(needles, userinfo.userinfo);
				}
				addWithRepresentations(needles, value);
			}
			const queryValues = querySecretValues(value);
			for (let queryIndex = 0; queryIndex < queryValues.length; queryIndex++) {
				const part = queryValues[queryIndex];
				if (part) addWithRepresentations(needles, part);
			}
			if (!envKeyLooksSensitive(key) || !isCollectableSecretValue(value)) continue;
			if (looksLikeUrl(value) && !userinfo && queryValues.length === 0) continue;
			addWithRepresentations(needles, value);
		} catch {
			// Skip this env entry; collection must never fail startup.
		}
	}
	return [...needles];
};

export const createExactSecretMatcher = (secrets: readonly string[]): EnvSecretMatcher => {
	const unique: string[] = [];
	const exact = new Set<string>();
	for (let index = 0; index < secrets.length; index++) {
		const secret = secrets[index];
		if (!secret || secret.length < MIN_ENV_SECRET_LENGTH || exact.has(secret)) continue;
		exact.add(secret);
		unique.push(secret);
	}
	if (unique.length === 0) return identityMatcher;
	unique.sort((left, right) => right.length - left.length);
	const minLen = unique[unique.length - 1]?.length ?? MIN_ENV_SECRET_LENGTH;

	return {
		needleCount: unique.length,
		redact(text: string): string {
			try {
				if (text.length < minLen) return text;
				if (exact.has(text)) return RASPUTIN_REDACTED;
				let result = text;
				for (let index = 0; index < unique.length; index++) {
					const needle = unique[index];
					if (!needle || result.length < needle.length) continue;
					if (result.indexOf(needle) === -1) continue;
					result = result.replaceAll(needle, RASPUTIN_REDACTED);
				}
				return result;
			} catch {
				return text;
			}
		},
	};
};

export const createEnvSecretMatcher = (env: NodeJS.ProcessEnv = process.env): EnvSecretMatcher => {
	try {
		return createExactSecretMatcher(collectEnvSecretValues(env));
	} catch {
		return identityMatcher;
	}
};
