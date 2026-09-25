import { describe, expect, test } from 'bun:test';
import { RASPUTIN_REDACTED } from '@rasputin-ai/core';
import { safeSerialize } from '../../src/execution-recorder/safe-serialize';

const SENSITIVE_KEYS = [
	'password',
	'passwd',
	'pwd',
	'passphrase',
	'password2',
	'cookie',
	'cookies',
	'set-cookie',
	'signedCookies',
	'secret',
	'secrets',
	'clientSecret',
	'authorization',
	'proxy-authorization',
	'bearer',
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
		Object.defineProperty(exploding, 'password', {
			enumerable: true,
			get() {
				passwordReads += 1;
				return 'must-not-read';
			},
		});
		const serialized = safeSerialize({
			nested: { password: 'secret-password', refreshToken: 'secret-refresh', ok: true },
			map: new Map([
				['cookie', 'secret-header'],
				['x-api-key', 'visible-header'],
				['user', 'ada'],
			]),
			instance: new Credentials(),
			exploding,
		}) as {
			nested: { password: string; refreshToken: string; ok: boolean };
			map: { entries: unknown[] };
			instance: { password: string; apiKey: string; id: number };
			exploding: { password: string };
		};

		expect(serialized.nested.password).toBe(RASPUTIN_REDACTED);
		expect(serialized.nested.refreshToken).toBe('secret-refresh');
		expect(serialized.nested.ok).toBe(true);
		expect(serialized.map.entries).toContainEqual(['cookie', RASPUTIN_REDACTED]);
		expect(serialized.map.entries).toContainEqual(['x-api-key', 'visible-header']);
		expect(serialized.map.entries).toContainEqual(['user', 'ada']);
		expect(serialized.instance.password).toBe(RASPUTIN_REDACTED);
		expect(serialized.instance.apiKey).toBe('secret-api-key');
		expect(serialized.instance.id).toBe(7);
		expect(serialized.exploding.password).toBe(RASPUTIN_REDACTED);
		expect(passwordReads).toBe(0);
		expect(JSON.stringify(serialized)).not.toContain('secret-password');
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
			`postgres://${RASPUTIN_REDACTED}@db.internal:5432/app?sslmode=require`,
		);
		expect(serialized.href).toBe(`https://${RASPUTIN_REDACTED}@example.com/path?q=ok`);
		expect(serialized.uri).toBe(`redis://${RASPUTIN_REDACTED}@cache.internal:6379/0`);
		expect(serialized.connectionUri).toBe(`postgres://${RASPUTIN_REDACTED}@db.internal/app`);
		expect(serialized.connectionUrl).toBe(`https://${RASPUTIN_REDACTED}@api.example.com/v1`);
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
			`https://${RASPUTIN_REDACTED}@example.com/login?token=SECRET_TOKEN&q=hello`,
		);
		expect(serialized.connectionUri).toBe(
			`postgres://${RASPUTIN_REDACTED}@db.internal/app?password=${RASPUTIN_REDACTED}`,
		);
		expect(JSON.stringify(serialized)).not.toContain('hunter2');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_DB');
		expect(JSON.stringify(serialized)).toContain('SECRET_TOKEN');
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
			isTokenExpired: false,
		}) as Record<string, unknown>;
		expect(serialized.session_id).toBe('sess');
		expect(serialized.card_number).toBe('4111');
		expect(serialized.mongoUri).toBe('mongodb://x');
		expect(serialized.REDIS_URL).toBe('redis://x');
		expect(serialized.password2).toBe(RASPUTIN_REDACTED);
		expect(serialized.TOKEN2).toBe('tok');
		expect(serialized.isTokenExpired).toBe(false);
	});

	test('custom redactKeys fold like the default policy', () => {
		const serialized = safeSerialize(
			{ customerEmail: 'a@b.c', customerEmail2: 'c@d.e', displayName: 'Ada' },
			{ redactKeys: ['customerEmail'] },
		) as Record<string, string>;
		expect(serialized.customerEmail).toBe(RASPUTIN_REDACTED);
		expect(serialized.customerEmail2).toBe(RASPUTIN_REDACTED);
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
		expect(serialized.rawHeaders).toEqual(['authorization', RASPUTIN_REDACTED]);
		expect(serialized.pairs[0]).toBe('authorization');
		expect(serialized.pairs[1]).toBe(RASPUTIN_REDACTED);
		expect(serialized.pairs[2]).toBe('cookie');
		expect(serialized.pairs[3]).toBe(RASPUTIN_REDACTED);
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
		expect(serialized.headers[0]?.value).toBe(RASPUTIN_REDACTED);
		expect(serialized.headers[1]?.value).toBe('visible-trace');
		expect(serialized.headers[2]?.key).toBe('cookie');
		expect(serialized.headers[2]?.value).toBe(RASPUTIN_REDACTED);
		expect(serialized.headers[3]?.value).toBe('ada');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_');
	});

	test('scrubs sensitive query keys only on URL-like fields', () => {
		const serialized = safeSerialize({
			url: 'https://example.com/login?password=SECRET_PASSWORD&token=SECRET_TOKEN&q=hello',
			originalUrl: '/auth?api_key=SECRET_KEY&sessionId=SECRET_SID',
			search: 'password=SECRET_SEARCH',
			query: 'api_key=SECRET_QUERY&q=hello',
			note: 'see /docs?password=guide for help',
			href: 'https://example.com/search?q=sessionId',
			comment: 'password=SECRET_TEXT',
		}) as {
			url: string;
			originalUrl: string;
			search: string;
			query: string;
			note: string;
			href: string;
			comment: string;
		};
		expect(serialized.url).toContain(`password=${RASPUTIN_REDACTED}`);
		expect(serialized.url).toContain('token=SECRET_TOKEN');
		expect(serialized.url).toContain('q=hello');
		expect(serialized.originalUrl).toContain('api_key=SECRET_KEY');
		expect(serialized.originalUrl).toContain('sessionId=SECRET_SID');
		expect(serialized.search).toBe(`password=${RASPUTIN_REDACTED}`);
		expect(serialized.query).toContain('api_key=SECRET_QUERY');
		expect(serialized.query).toContain('q=hello');
		expect(serialized.note).toContain('password=guide');
		expect(serialized.href).toContain('q=sessionId');
		expect(serialized.comment).toBe('password=SECRET_TEXT');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_PASSWORD');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_SEARCH');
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
		expect(serialized.pairs[1]?.value).toBe(RASPUTIN_REDACTED);
		expect(serialized.pairs[2]?.value).toBe(RASPUTIN_REDACTED);
		expect(serialized.pairs[3]?.value).toBe('SECRET_KEY');
		expect(serialized.pairs[4]?.value).toBe(RASPUTIN_REDACTED);
		expect(JSON.stringify(serialized)).not.toContain('SECRET_AUTH');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_PROXY');
		expect(JSON.stringify(serialized)).not.toContain('SECRET_COOKIE');
	});

	test('covers the conservative default key set', () => {
		const value = Object.fromEntries(SENSITIVE_KEYS.map((key) => [key, `leak-${key}`]));
		const serialized = safeSerialize(value, { maxObjectKeys: 80 }) as Record<string, string>;
		for (const key of SENSITIVE_KEYS) {
			expect(serialized[key]).toBe(RASPUTIN_REDACTED);
		}
	});
});
