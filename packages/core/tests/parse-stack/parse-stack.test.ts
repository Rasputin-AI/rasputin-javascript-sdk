import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capturedErrors } from '../../fixtures/captured-errors';
import { parseStack } from '../../src/parse-stack/parse-stack';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/stacks');
const load = (name: string) => readFileSync(join(fixturesDir, name), 'utf8');

describe('parseStack — live bun/node captures', () => {
	test('bun named', () => {
		const frames = parseStack(load('bun-named.txt'));
		expect(frames[0]).toEqual({
			file: '/APP_ROOT/packages/sdk/core/fixtures/_gen/sample.ts',
			function: 'namedThrow',
			line: 9,
			column: 12,
		});
		expect(frames.some((f) => f.file === 'native')).toBe(true);
	});

	test('bun anonymous + async + node_modules', () => {
		expect(parseStack(load('bun-anon.txt'))[0]?.function).toBe('anonThrow');
		expect(parseStack(load('bun-async.txt'))[0]).toMatchObject({
			function: 'asyncThrow',
			line: 5,
		});
		expect(parseStack(load('bun-node-modules.txt'))[0]).toMatchObject({
			function: 'fromLib',
			file: expect.stringContaining('node_modules/fake-lib'),
		});
	});

	test('node named strips file:// and keeps node: internals', () => {
		const frames = parseStack(load('node-named.txt'));
		expect(frames[0]).toEqual({
			file: '/APP_ROOT/packages/sdk/core/fixtures/_gen/sample.ts',
			function: 'namedThrow',
			line: 9,
			column: 8,
		});
		expect(frames.find((f) => f.file.startsWith('node:'))).toEqual({
			file: 'node:internal/modules/esm/module_job',
			function: 'ModuleJob.run',
			line: 343,
			column: 25,
		});
	});

	test('node anonymous + async + node_modules', () => {
		expect(parseStack(load('node-anon.txt'))[0]?.function).toBe('anonThrow');
		const asyncFrames = parseStack(load('node-async.txt'));
		expect(asyncFrames[0]?.function).toBe('asyncThrow');
		expect(asyncFrames[1]?.function).toBe('capture');
		expect(parseStack(load('node-node-modules.txt'))[0]?.function).toBe('fromLib');
	});

	test('stackTraceLimit truncation can leave only runtime frames', () => {
		const frames = parseStack(load('node-stack-trace-limit.txt'));
		expect(frames.length).toBeLessThanOrEqual(10);
		expect(frames.length).toBeGreaterThan(0);
		expect(
			frames.every(
				(frame) => frame.file.startsWith('node:') || frame.file.includes('node_modules'),
			),
		).toBe(true);
	});
});

describe('parseStack — captured errors', () => {
	for (const [name, { stack, frames }] of Object.entries(capturedErrors)) {
		test(name, () => {
			expect(parseStack(stack)).toEqual([...frames]);
		});
	}
});

describe('parseStack — guards', () => {
	test('ignores empty / non-frame lines', () => {
		expect(parseStack('')).toEqual([]);
		expect(parseStack('Error: boom')).toEqual([]);
		expect(parseStack('TypeError: user@host failed')).toEqual([]);
		expect(parseStack('    at somethingWithoutLocation')).toEqual([]);
		expect(parseStack('    at <anonymous>')).toEqual([]);
	});

	test('native frame keeps a file marker', () => {
		expect(parseStack('error\n at Array.forEach (native)')).toEqual([
			{ file: 'native', function: 'Array.forEach' },
		]);
	});
});
