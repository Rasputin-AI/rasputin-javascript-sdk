import { describe, expect, test } from 'bun:test';
import * as fastifySdk from '../src/index';

describe('public @rasputin-ai/fastify API', () => {
	test('the package root exports only RasputinInit', () => {
		expect(Object.keys(fastifySdk).sort()).toEqual(['RasputinInit']);
	});
});
