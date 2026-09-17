import { describe, expect, test } from 'bun:test';
import { propertyNameIsSensitive } from '../../src/derivation/sensitive-property-name';

const SENSITIVE = [
	'password',
	'Password',
	'passwd',
	'token',
	'accessToken',
	'access_token',
	'ACCESS-TOKEN',
	'refreshToken',
	'sessionToken',
	'apiKey',
	'api_key',
	'apikey',
	'x-api-key',
	'X-API-KEY',
	'auth',
	'authorization',
	'Authorization',
	'cookie',
	'set-cookie',
	'Set-Cookie',
	'clientSecret',
	'client_secret',
	'credential',
	'credentials',
	'privateKey',
	'private_key',
	'AWS_SECRET_ACCESS_KEY',
	'DB_PASSWORD_HASH',
	'dbPasswordHash',
	'XMLHttpRequestToken',
	'password1',
	'password2',
	'pwd',
	'passphrase',
	'jwt',
	'JWT',
	'bearer',
	'otp',
	'totp',
	'pin',
	'mfaCode',
	'sessionId',
	'sid',
	'DATABASE_URL',
	'databaseUrl',
	'database_url',
	'connectionString',
	'dsn',
	'mongoUri',
	'redisUrl',
	'privkey',
	'pem',
	'signingKey',
	'encryptionKey',
	'cvv',
	'cvc',
	'cardNumber',
	'ssn',
	'TOKEN2',
	'xSecret2',
	'cookies',
	'signedCookies',
	'secrets',
	'MONGODB_URI',
	'mongoUrl',
	'redisUri',
	'POSTGRES_URL',
	'DATABASE_URI',
	'masterKey',
	'serviceRoleKey',
	'STRIPE_KEY',
	'twoFactorCode',
	'securityCode',
	'rawHeaders',
	'proxy-authorization',
	'Proxy-Authorization',
];

const NOT_SENSITIVE = [
	'user',
	'author',
	'tokenizer',
	'key',
	'message',
	'id',
	'keyboard',
	'monkey',
	'secretary',
	'spin',
	'url',
	'header',
	'_header',
	'headers',
];

describe('sensitive property names', () => {
	test('redacts common credential key variants', () => {
		for (const key of SENSITIVE) {
			expect(propertyNameIsSensitive(key), key).toBe(true);
		}
	});

	test('does not redact ordinary non-sensitive keys', () => {
		for (const key of NOT_SENSITIVE) {
			expect(propertyNameIsSensitive(key), key).toBe(false);
		}
	});
});
