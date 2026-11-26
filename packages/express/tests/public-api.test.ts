import { describe, expect, test } from 'bun:test';
import * as expressSdk from '../src/index';

describe('public @rasputin-ai/express API', () => {
	test('the package root exports only RasputinInit', () => {
		expect(Object.keys(expressSdk).sort()).toEqual(['RasputinInit']);
	});
});
