import { describe, expect, test } from 'bun:test';
import { RASPUTIN_REDACTED } from '../../src/derivation/rasputin-redacted';
import {
	collectEnvSecretValues,
	createEnvSecretMatcher,
	createExactSecretMatcher,
} from '../../src/derivation/redact-env-secret-values';

const envOf = (entries: Record<string, string | undefined>): NodeJS.ProcessEnv => ({ ...entries });

describe('collectEnvSecretValues', () => {
	test('collects likely secret values and skips ordinary config', () => {
		const needles = new Set(
			collectEnvSecretValues(
				envOf({
					API_SECRET: 'super-secret-value',
					AWS_ACCESS_KEY_ID: 'AKIATESTACCESSKEY1',
					AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
					NODE_ENV: 'production',
					PORT: '3000',
					PATH: '/usr/bin:/bin',
					PWD: '/Users/ada/project',
					NEXTAUTH_URL: 'https://app.example.com',
					AUTH_MODE: 'production',
					APP_NAME: 'storefront',
				}),
			),
		);

		expect(needles.has('super-secret-value')).toBe(true);
		expect(needles.has('AKIATESTACCESSKEY1')).toBe(true);
		expect(needles.has('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).toBe(true);
		expect(needles.has('production')).toBe(false);
		expect(needles.has('3000')).toBe(false);
		expect(needles.has('/usr/bin:/bin')).toBe(false);
		expect(needles.has('/Users/ada/project')).toBe(false);
		expect(needles.has('https://app.example.com')).toBe(false);
		expect(needles.has('storefront')).toBe(false);
	});

	test('extracts connection-URL passwords and their encodings', () => {
		const needles = new Set(
			collectEnvSecretValues(
				envOf({
					APP_DB: 'postgres://app:p%40ssw0rd-hunter2@db.internal:5432/app',
					DATABASE_URL: 'postgres://app:p%40ssw0rd-hunter2@db.internal:5432/app?sslmode=require',
					REDIS_URL: 'redis://cache.internal:6379/0?password=redis-pass-99',
				}),
			),
		);

		expect(needles.has('p@ssw0rd-hunter2')).toBe(true);
		expect(needles.has('p%40ssw0rd-hunter2')).toBe(true);
		expect(needles.has('redis-pass-99')).toBe(true);
		expect(needles.has('app:p%40ssw0rd-hunter2')).toBe(true);
		expect(
			[...needles].some((needle) => needle.includes('postgres://app:p%40ssw0rd-hunter2@')),
		).toBe(true);
	});

	test('adds URL-encoded and JSON-escaped representations', () => {
		const needles = new Set(
			collectEnvSecretValues(
				envOf({
					API_SECRET: 'p@ss word',
				}),
			),
		);
		expect(needles.has('p@ss word')).toBe(true);
		expect(needles.has('p%40ss%20word')).toBe(true);
		expect(needles.has('p%40ss+word')).toBe(true);
	});

	test('ignores unreadable env entries', () => {
		const env = {};
		Object.defineProperty(env, 'API_SECRET', {
			enumerable: true,
			get() {
				throw new Error('blocked');
			},
		});
		expect(() => collectEnvSecretValues(env as NodeJS.ProcessEnv)).not.toThrow();
		expect(collectEnvSecretValues(env as NodeJS.ProcessEnv)).toEqual([]);
	});

	test('skips short values that would wreck ordinary text', () => {
		const needles = collectEnvSecretValues(
			envOf({
				API_SECRET: 'short',
				PASSWORD: 'abc',
			}),
		);
		expect(needles).toEqual([]);
	});
});

describe('createExactSecretMatcher', () => {
	test('replaces exact values inside any string, longest first', () => {
		const matcher = createExactSecretMatcher(['postgres://app:hunter2@localhost/db', 'hunter2']);
		expect(matcher.redact('fail postgres://app:hunter2@localhost/db')).toBe(
			`fail ${RASPUTIN_REDACTED}`,
		);
		expect(matcher.redact('password authentication failed for hunter2')).toBe(
			`password authentication failed for ${RASPUTIN_REDACTED}`,
		);
		expect(matcher.redact('hunter2')).toBe(RASPUTIN_REDACTED);
		expect(matcher.redact('Hunter2')).toBe('Hunter2');
		expect(matcher.redact('ok')).toBe('ok');
	});

	test('never throws into the caller', () => {
		const matcher = createExactSecretMatcher(['secret-value']);
		expect(matcher.redact('')).toBe('');
		expect(matcher.redact('plain')).toBe('plain');
	});
});

describe('createEnvSecretMatcher', () => {
	test('builds a matcher from env and stays inert when nothing looks secret', () => {
		const empty = createEnvSecretMatcher(envOf({ NODE_ENV: 'test', PORT: '3000' }));
		expect(empty.needleCount).toBe(0);
		expect(empty.redact('leave this alone')).toBe('leave this alone');

		const armed = createEnvSecretMatcher(envOf({ API_SECRET: 'super-secret-value' }));
		expect(armed.redact('token=super-secret-value')).toBe(`token=${RASPUTIN_REDACTED}`);
	});
});
