import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { transformSource } from '../transform-source';
import { instrumentationTreesAreIsomorphic } from '../verify-instrumentation-isomorphism';

describe('transform-time structural verification', () => {
	test('accepted transforms stay isomorphic to the original tree', () => {
		const cases = [
			'function add(a, b) { return a + b }',
			'async function later(x) { return await x }',
			'const f = async (x) => await x',
			'const g = async (x) => await Promise.resolve(x + 1)',
			'const id = <T>(value: T) => value',
			'async function labeled() { outer: for (const x of [1]) { if (x) break outer; return x } }',
		];
		for (const source of cases) {
			const filePath = resolve('node/src/auto-instrumentation/tests/fixtures/iso.ts');
			const transformed = transformSource(source, { filePath });
			expect(transformed, source).toBeDefined();
			expect(
				instrumentationTreesAreIsomorphic(filePath, source, transformed?.code ?? ''),
				source,
			).toBe(true);
		}
	});

	test('a control-flow rewrite is rejected and falls back to original source', () => {
		expect(
			instrumentationTreesAreIsomorphic(
				'bad.js',
				'async function f(){ return 1 }',
				'async function f(){ if (false) return 1 }',
			),
		).toBe(false);
	});
});
