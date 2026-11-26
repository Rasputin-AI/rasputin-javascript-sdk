import { describe, expect, test } from 'bun:test';
import * as honoSdk from '../src/index';

describe('public @rasputin-ai/hono API', () => {
	test('the package root exports only RasputinInit', () => {
		expect(Object.keys(honoSdk).sort()).toEqual(['RasputinInit']);
	});
});
