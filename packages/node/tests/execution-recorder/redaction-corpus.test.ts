import { describe, expect, test } from 'bun:test';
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

describe('capture without local redaction', () => {
	test('keeps sensitive keys, Maps, class fields, and skips getters', () => {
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
			exploding: { password: unknown };
		};

		expect(serialized.nested.password).toBe('secret-password');
		expect(serialized.nested.refreshToken).toBe('secret-refresh');
		expect(serialized.map.entries).toContainEqual(['cookie', 'secret-header']);
		expect(serialized.instance.password).toBe('secret-password');
		expect(serialized.exploding.password).toEqual({ __rasputin_type: 'accessor' });
		expect(passwordReads).toBe(0);
	});

	test('keeps URL userinfo and query values on URL-like fields', () => {
		const serialized = safeSerialize({
			url: 'postgres://user:hunter2@db.internal:5432/app?password=SECRET_DB',
			note: 'postgres://user:hunter2@localhost/db',
		}) as { url: string; note: string };
		expect(serialized.url).toContain('hunter2');
		expect(serialized.url).toContain('SECRET_DB');
		expect(serialized.note).toContain('hunter2');
	});

	test('ignores local redactKeys during capture', () => {
		const serialized = safeSerialize(
			{ customerEmail: 'a@b.c', password: 'pw', displayName: 'Ada' },
			{ redactKeys: ['customerEmail'] },
		) as Record<string, string>;
		expect(serialized.customerEmail).toBe('a@b.c');
		expect(serialized.password).toBe('pw');
		expect(serialized.displayName).toBe('Ada');
	});

	test('keeps header pairs and array name/value sequences', () => {
		const serialized = safeSerialize({
			pairs: ['authorization', 'Bearer SECRET-BEARER-TOKEN', 'x-trace', 'visible'],
			headers: [{ name: 'authorization', value: 'Bearer SECRET_BEARER' }],
		}) as { pairs: unknown[]; headers: Array<{ value: string }> };
		expect(serialized.pairs[1]).toBe('Bearer SECRET-BEARER-TOKEN');
		expect(serialized.headers[0]?.value).toBe('Bearer SECRET_BEARER');
	});

	test('captures the conservative default key set as raw values', () => {
		const value = Object.fromEntries(SENSITIVE_KEYS.map((key) => [key, `leak-${key}`]));
		const serialized = safeSerialize(value, { maxObjectKeys: 80 }) as Record<string, string>;
		for (const key of SENSITIVE_KEYS) {
			expect(serialized[key]).toBe(`leak-${key}`);
		}
	});
});
