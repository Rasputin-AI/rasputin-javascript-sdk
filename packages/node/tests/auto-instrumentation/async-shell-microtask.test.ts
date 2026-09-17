import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { settlementIndex, thenOrder } from './settlement-oracle';

const load = (source: string, fileName: string, name: string) => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/auto-instrumentation/fixtures', fileName),
	});
	if (!transformed) throw new Error('transform failed');
	return {
		plain: new Function(`${source}; return ${name};`)() as () => Promise<unknown>,
		instrumented: new Function(`${transformed.code}; return ${name};`)() as () => Promise<unknown>,
	};
};

describe('async suspend/resume microtask contract', () => {
	test('plain and instrumented no-await settlement match Promise.resolve().then', async () => {
		const { plain, instrumented } = load(
			`async function fast(){ return 1 }`,
			'micro-resolve.js',
			'fast',
		);
		expect(await thenOrder(instrumented)).toBe(await thenOrder(plain));
		expect(await settlementIndex(instrumented)).toBe(await settlementIndex(plain));
	});

	test('Promise.race prefers the same winner as the uninstrumented function', async () => {
		const { plain, instrumented } = load(
			`async function inst(){ return 'inst' }`,
			'micro-race.js',
			'inst',
		);
		expect(await Promise.race([instrumented(), Promise.resolve('other')])).toBe(
			await Promise.race([plain(), Promise.resolve('other')]),
		);
	});

	test('mixed rejection race matches the uninstrumented no-await rejection', async () => {
		const { plain, instrumented } = load(
			`async function inst(){ throw new Error('inst') }`,
			'micro-rej.js',
			'inst',
		);
		const winner = async (fn: () => Promise<unknown>) =>
			Promise.race([fn(), Promise.resolve('other')]).then(
				(value) => value,
				(error: Error) => error.message,
			);
		expect(await winner(instrumented)).toBe(await winner(plain));
	});

	test('return await and pending promises keep settlement parity', async () => {
		const cases = [
			[`async function f(){ return await Promise.resolve(2) }`, 'f'],
			[`async function f(){ return Promise.resolve(2) }`, 'f'],
			[
				`async function f(){ return new Promise((resolve) => queueMicrotask(() => resolve(3))) }`,
				'f',
			],
			[`async function f(){ throw new Error('before') }`, 'f'],
			[`async function f(){ await Promise.resolve(); throw new Error('after') }`, 'f'],
			[
				`async function f(){ try { await Promise.reject(new Error('x')) } catch { return 1 } }`,
				'f',
			],
			[`async function f(){ await Promise.reject(new Error('x')) }`, 'f'],
			[
				`async function f(){ try { return await Promise.resolve(1) } finally { await Promise.resolve() } }`,
				'f',
			],
			[`async function f(){ const g = async (n) => n ? await g(n-1) : 0; return await g(2) }`, 'f'],
		] as const;
		for (const [source, name] of cases) {
			const { plain, instrumented } = load(source, `micro-${name}-${source.length}.js`, name);
			expect(await settlementIndex(instrumented), source).toBe(await settlementIndex(plain));
			expect(await thenOrder(instrumented), source).toBe(await thenOrder(plain));
		}
	});

	test('Node legacy ALS and AsyncContextFrame keep race winners', () => {
		const source = `async function f(){ return 1 }`;
		const transformed = transformSource(source, {
			filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/micro-node-race.js'),
		});
		if (!transformed) throw new Error('transform failed');
		const script = `${transformed.code}; Promise.race([f(), Promise.resolve("other")]).then((v) => process.stdout.write(String(v)))`;
		for (const args of [[], ['--experimental-async-context-frame']]) {
			const result = spawnSync('node', [...args, '-e', script], {
				encoding: 'utf8',
				env: { ...process.env, RASPUTIN_SUPPRESS_ASYNC_CONTEXT_FRAME_WARNING: '1' },
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe('1');
		}
	});
});
