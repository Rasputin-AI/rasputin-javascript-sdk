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

	test('fastify exports only reference published dist files', () => {
		expect(collectPackExportErrors('fastify')).toEqual([]);
	});

	test('hono exports only reference published dist files', () => {
		expect(collectPackExportErrors('hono')).toEqual([]);
	});

	test('koa exports only reference published dist files', () => {
		expect(collectPackExportErrors('koa')).toEqual([]);
	});

	test('sveltekit exports only reference published dist files', () => {
		expect(collectPackExportErrors('sveltekit')).toEqual([]);
	});
});
