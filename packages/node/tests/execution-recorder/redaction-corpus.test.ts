import { describe, expect, test } from 'bun:test';
import { safeSerialize } from '../../src/execution-recorder/safe-serialize';

const SENSITIVE_KEYS = [
	'password',
	'passwd',
	'accessToken',
	'access_token',
	'refreshToken',
	'sessionToken',
	'apiKey',
	'api_key',
	'x-api-key',
	'authorization',
	'cookie',
	'set-cookie',
	'clientSecret',
	'credential',
	'privateKey',
	'AWS_SECRET_ACCESS_KEY',
	'DB_PASSWORD_HASH',
	'password2',
	'pwd',
	'passphrase',
	'jwt',
	'bearer',
	'otp',
	'totp',
	'pin',
	'mfaCode',
	'sessionId',
	'sid',
	'DATABASE_URL',
	'databaseUrl',
	'connectionString',
	'dsn',
	'mongoUri',
	'redisUrl',
	'privkey',
	'pem',
	'signingKey',
	'encryptionKey',
	'cvv',
	'cardNumber',
	'ssn',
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
	'cvc',
	'securityCode',
	'twoFactorCode',
	'rawHeaders',
	'proxy-authorization',
];

describe('redaction corpus', () => {
	test('redacts sensitive keys on objects, Maps, class instances, and nested values', () => {
		class Credentials {
			password = 'secret-password';
			apiKey = 'secret-api-key';
			id = 7;
		}
		let passwordReads = 0;
		const exploding = {};
		Object.defineProperty(exploding, 'accessToken', {
			enumerable: true,
			get() {
				passwordReads += 1;
				return 'must-not-read';
			},
		});
		const serialized = safeSerialize({
			nested: { refreshToken: 'secret-refresh', ok: true },
			map: new Map([
				['x-api-key', 'secret-header'],
				['user', 'ada'],
			]),
			instance: new Credentials(),
			exploding,
		}) as {
			nested: { refreshToken: string; ok: boolean };
			map: { entries: unknown[] };
			instance: { password: string; apiKey: string; id: number };
			exploding: { accessToken: string };
		};

		expect(serialized.nested.refreshToken).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.nested.ok).toBe(true);
		expect(serialized.map.entries).toContainEqual(['x-api-key', '[RASPUTIN_REDACTED]']);
		expect(serialized.map.entries).toContainEqual(['user', 'ada']);
		expect(serialized.instance.password).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.instance.apiKey).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.instance.id).toBe(7);
		expect(serialized.exploding.accessToken).toBe('[RASPUTIN_REDACTED]');
		expect(passwordReads).toBe(0);
		expect(JSON.stringify(serialized)).not.toContain('secret-');
		expect(JSON.stringify(serialized)).not.toContain('must-not-read');
	});

	test('does not scan secrets inside ordinary non-sensitive string values', () => {
		const serialized = safeSerialize({
			note: 'postgres://user:hunter2@localhost/db password=hunter2 jwt=aaa.bbb.ccc',
		}) as { note: string };
		expect(serialized.note).toContain('hunter2');
		expect(serialized.note).toContain('jwt=aaa.bbb.ccc');
	});

	test('redacts userinfo on URL-like fields and preserves the rest', () => {
		const serialized = safeSerialize({
			url: 'postgres://user:hunter2@db.internal:5432/app?sslmode=require',
			href: 'https://user:hunter2@example.com/path?q=ok',
			uri: 'redis://:hunter2@cache.internal:6379/0',
			connectionUri: 'postgres://app:hunter2@db.internal/app',
			connectionUrl: 'https://alice:hunter2@api.example.com/v1',
			comment: 'postgres://user:hunter2@localhost/db',
			note: 'see postgres://user:hunter2@localhost/db',
		}) as {
			url: string;
			href: string;
			uri: string;
			connectionUri: string;
			connectionUrl: string;
			comment: string;
			note: string;
		};
		expect(serialized.url).toBe(
			'postgres://[RASPUTIN_REDACTED]@db.internal:5432/app?sslmode=require',
		);
		expect(serialized.href).toBe('https://[RASPUTIN_REDACTED]@example.com/path?q=ok');
		expect(serialized.uri).toBe('redis://[RASPUTIN_REDACTED]@cache.internal:6379/0');
		expect(serialized.connectionUri).toBe('postgres://[RASPUTIN_REDACTED]@db.internal/app');
		expect(serialized.connectionUrl).toBe('https://[RASPUTIN_REDACTED]@api.example.com/v1');
		expect(serialized.comment).toContain('hunter2');
		expect(serialized.note).toContain('hunter2');
		expect(serialized.url).not.toContain('hunter2');
		expect(serialized.href).not.toContain('hunter2');
		expect(serialized.uri).not.toContain('hunter2');
		expect(serialized.connectionUri).not.toContain('hunter2');
		expect(serialized.connectionUrl).not.toContain('hunter2');
	});

	test('keeps query-string scrubbing on URL-like fields after userinfo redaction', () => {
		const serialized = safeSerialize({
			url: 'https://user:hunter2@example.com/login?token=SECRET_TOKEN&q=hello',
			connectionUri: 'postgres://app:hunter2@db.internal/app?password=SECRET_DB',
		}) as { url: string; connectionUri: string };
		expect(serialized.url).toBe(
			'https://[RASPUTIN_REDACTED]@example.com/login?token=[RASPUTIN_REDACTED]&q=hello',
		);
		expect(serialized.connectionUri).toBe(
			'postgres://[RASPUTIN_REDACTED]@db.internal/app?password=[RASPUTIN_REDACTED]',
		);
		expect(JSON.stringify(serialized)).not.toContain('hunter2');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_');
	});

	test('does not invent userinfo redaction on ordinary URLs or non-URL fields', () => {
		const serialized = safeSerialize({
			url: 'https://example.com/path',
			href: 'https://example.com/search?q=sessionId',
			path: '/orders/42',
			note: 'postgres://user:hunter2@localhost/db',
			headers: 'Authorization: Bearer SECRET',
		}) as {
			url: string;
			href: string;
			path: string;
			note: string;
			headers: string;
		};
		expect(serialized.url).toBe('https://example.com/path');
		expect(serialized.href).toBe('https://example.com/search?q=sessionId');
		expect(serialized.path).toBe('/orders/42');
		expect(serialized.note).toContain('hunter2');
		expect(serialized.headers).toBe('Authorization: Bearer SECRET');
	});

	test('covers snake_case, camelCase, SCREAMING_SNAKE_CASE, and digit suffixes', () => {
		const serialized = safeSerialize({
			session_id: 'sess',
			card_number: '4111',
			mongoUri: 'mongodb://x',
			REDIS_URL: 'redis://x',
			password2: 'pw',
			TOKEN2: 'tok',
		}) as Record<string, string>;
		expect(serialized.session_id).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.card_number).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.mongoUri).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.REDIS_URL).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.password2).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.TOKEN2).toBe('[RASPUTIN_REDACTED]');
	});

	test('custom redactKeys fold like the default policy', () => {
		const serialized = safeSerialize(
			{ customerEmail: 'a@b.c', customerEmail2: 'c@d.e', displayName: 'Ada' },
			{ redactKeys: ['customerEmail'] },
		) as Record<string, string>;
		expect(serialized.customerEmail).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.customerEmail2).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.displayName).toBe('Ada');
	});

	test('redacts values after sensitive header names in string arrays', () => {
		const serialized = safeSerialize({
			pairs: [
				'authorization',
				'Bearer SECRET-BEARER-TOKEN',
				'cookie',
				'sid=SECRET-COOKIE',
				'x-trace',
				'visible',
			],
			rawHeaders: ['authorization', 'Bearer SECRET-BEARER-TOKEN'],
		}) as { pairs: unknown[]; rawHeaders: unknown };
		expect(serialized.rawHeaders).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.pairs[0]).toBe('authorization');
		expect(serialized.pairs[1]).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.pairs[2]).toBe('cookie');
		expect(serialized.pairs[3]).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.pairs[5]).toBe('visible');
	});

	test('redacts pair objects whose name or key identifies a sensitive field', () => {
		const serialized = safeSerialize({
			headers: [
				{ name: 'authorization', value: 'Bearer SECRET_BEARER' },
				{ name: 'x-trace', value: 'visible-trace' },
				{ key: 'cookie', value: 'sid=SECRET_COOKIE' },
				{ key: 'user', value: 'ada' },
			],
		}) as { headers: Array<{ name?: string; key?: string; value: string }> };
		expect(serialized.headers[0]?.name).toBe('authorization');
		expect(serialized.headers[0]?.value).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.headers[1]?.value).toBe('visible-trace');
		expect(serialized.headers[2]?.key).toBe('cookie');
		expect(serialized.headers[2]?.value).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.headers[3]?.value).toBe('ada');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_');
	});

	test('scrubs sensitive query keys only on URL-like fields', () => {
		const serialized = safeSerialize({
			url: 'https://example.com/login?token=SECRET_TOKEN&q=hello',
			originalUrl: '/auth?api_key=SECRET_KEY&sessionId=SECRET_SID',
			search: 'token=SECRET_SEARCH',
			query: 'api_key=SECRET_QUERY&q=hello',
			note: 'see /docs?token=guide for help',
			href: 'https://example.com/search?q=sessionId',
			comment: 'token=SECRET_TEXT',
		}) as {
			url: string;
			originalUrl: string;
			search: string;
			query: string;
			note: string;
			href: string;
			comment: string;
		};
		expect(serialized.url).toContain('token=[RASPUTIN_REDACTED]');
		expect(serialized.url).toContain('q=hello');
		expect(serialized.originalUrl).toContain('api_key=[RASPUTIN_REDACTED]');
		expect(serialized.originalUrl).toContain('sessionId=[RASPUTIN_REDACTED]');
		expect(serialized.search).toBe('token=[RASPUTIN_REDACTED]');
		expect(serialized.query).toContain('api_key=[RASPUTIN_REDACTED]');
		expect(serialized.query).toContain('q=hello');
		expect(serialized.note).toContain('token=guide');
		expect(serialized.href).toContain('q=sessionId');
		expect(serialized.comment).toBe('token=SECRET_TEXT');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_TOKEN');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_KEY');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_SEARCH');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_QUERY');
	});

	test('does not treat a generic header pair name as a secret', () => {
		const serialized = safeSerialize({
			pairs: [
				{ name: 'header', value: 'ordinary-value' },
				{ name: 'authorization', value: 'Bearer SECRET_AUTH' },
				{ name: 'proxy-authorization', value: 'Basic SECRET_PROXY' },
				{ name: 'x-api-key', value: 'SECRET_KEY' },
				{ key: 'set-cookie', value: 'sid=SECRET_COOKIE' },
			],
			header: 'visible-header-field',
		}) as {
			pairs: Array<{ name?: string; key?: string; value: string }>;
			header: string;
		};
		expect(serialized.header).toBe('visible-header-field');
		expect(serialized.pairs[0]?.value).toBe('ordinary-value');
		expect(serialized.pairs[1]?.value).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.pairs[2]?.value).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.pairs[3]?.value).toBe('[RASPUTIN_REDACTED]');
		expect(serialized.pairs[4]?.value).toBe('[RASPUTIN_REDACTED]');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_');
	});

	test('covers the conservative default key set', () => {
		const value = Object.fromEntries(SENSITIVE_KEYS.map((key) => [key, `leak-${key}`]));
		const serialized = safeSerialize(value, { maxObjectKeys: 80 }) as Record<string, string>;
		for (const key of SENSITIVE_KEYS) {
			expect(serialized[key]).toBe('[RASPUTIN_REDACTED]');
		}
	});
});
