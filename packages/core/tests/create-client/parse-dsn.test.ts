import { describe, expect, test } from 'bun:test';
import { isLocalDsnPublicKey, parseDsn } from '../../src/create-client/parse-dsn';

describe('parseDsn', () => {
	test('reads the public key, host, and project id', () => {
		expect(parseDsn('https://rdn_abc@api.rasputinai.dev/proj_1')).toEqual({
			publicKey: 'rdn_abc',
			apiUrl: 'https://api.rasputinai.dev',
			projectId: 'proj_1',
		});
		expect(parseDsn('http://rdn_test@localhost:3000/proj_test')).toEqual({
			publicKey: 'rdn_test',
			apiUrl: 'http://localhost:3000',
			projectId: 'proj_test',
		});
	});

	test('rejects blank, privileged keys, and malformed values', () => {
		expect(parseDsn('')).toBeNull();
		expect(parseDsn('   ')).toBeNull();
		expect(parseDsn('rp_secret')).toBeNull();
		expect(parseDsn('rpb_public')).toBeNull();
		expect(parseDsn('https://api.rasputinai.dev/proj_1')).toBeNull();
		expect(parseDsn('https://not-a-dsn@api.rasputinai.dev/proj_1')).toBeNull();
		expect(parseDsn('https://rdn_abc@api.rasputinai.dev/')).toBeNull();
	});
});

describe('isLocalDsnPublicKey', () => {
	test('identifies local-only public keys', () => {
		expect(isLocalDsnPublicKey('rdn_local')).toBe(true);
		expect(isLocalDsnPublicKey('rdn_abc_local')).toBe(true);
		expect(isLocalDsnPublicKey('rdn_abc')).toBe(false);
	});
});
