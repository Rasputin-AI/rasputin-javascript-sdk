import { describe, expect, test } from 'bun:test';
import { propertyNameIsSensitive } from '../../src/derivation/sensitive-property-name';

const SENSITIVE = [
	'password',
	'Password',
	'passwd',
	'pwd',
	'passphrase',
	'userPassword',
	'password1',
	'password2',
	'cookie',
	'cookies',
	'signedCookies',
	'set-cookie',
	'Set-Cookie',
	'sessionCookie',
	'secret',
	'secrets',
	'clientSecret',
	'client_secret',
	'authorization',
	'Authorization',
	'proxy-authorization',
	'Proxy-Authorization',
	'bearer',
];

const NOT_SENSITIVE = [
	'user',
	'author',
	'token',
	'tokenizer',
	'isTokenExpired',
	'accessToken',
	'access_token',
	'refreshToken',
	'apiKey',
	'api_key',
	'x-api-key',
	'auth',
	'credential',
	'credentials',
	'privateKey',
	'jwt',
	'otp',
	'pin',
	'sessionId',
	'sid',
	'DATABASE_URL',
	'dsn',
	'rawHeaders',
	'key',
	'message',
	'id',
	'keyboard',
	'monkey',
	'secretary',
	'spin',
	'url',
	'header',
	'headers',
	'cookieBanner',
	'isSecret',
	'isCookieEnabled',
	'DB_PASSWORD_HASH',
	'TOKEN2',
	'cardNumber',
	'ssn',
	'AWS_SECRET_ACCESS_KEY',
];

describe('sensitive property names', () => {
	test('redacts names that are the secret itself', () => {
		for (const key of SENSITIVE) {
			expect(propertyNameIsSensitive(key), key).toBe(true);
		}
	});

	test('does not redact names that might not be a secret value', () => {
		for (const key of NOT_SENSITIVE) {
			expect(propertyNameIsSensitive(key), key).toBe(false);
		}
	});
});
