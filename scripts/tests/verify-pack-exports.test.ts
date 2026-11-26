import { describe, expect, test } from 'bun:test';
import { collectPackExportErrors } from '../verify-pack-exports';

describe('collectPackExportErrors', () => {
	test('core exports only reference published dist files', () => {
		expect(collectPackExportErrors('core')).toEqual([]);
	});

	test('node exports only reference published dist files', () => {
		expect(collectPackExportErrors('node')).toEqual([]);
	});

	test('elysia exports only reference published dist files', () => {
		expect(collectPackExportErrors('elysia')).toEqual([]);
	});

	test('express exports only reference published dist files', () => {
		expect(collectPackExportErrors('express')).toEqual([]);
	});

	test('sveltekit exports only reference published dist files', () => {
		expect(collectPackExportErrors('sveltekit')).toEqual([]);
	});
});
