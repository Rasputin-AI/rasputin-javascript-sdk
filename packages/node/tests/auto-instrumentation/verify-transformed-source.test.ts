import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { transformedSourceIsInvalid, transformSource } from '@rasputin-ai/instrumentation';
import { transformSourceCached } from '../../src/auto-instrumentation/transform-disk-cache';

describe('transformed source verification', () => {
	test('engine validation rejects a jump to a label that no longer binds', () => {
		const invalid = `
async function labeled(items) {
  outer: __rasputinH__.suspend();
  try {
    for await (const x of items) {
      if (x === 2) continue outer;
    }
  } finally {
    __rasputinH__.resume();
  }
}
`;
		expect(transformedSourceIsInvalid('labeled.js', invalid)).toBe(true);
	});

	test('valid instrumented source is accepted', () => {
		const transformed = transformSource('function add(a, b) { return a + b; }', {
			filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/verify-ok.js'),
		});
		expect(transformed).toBeDefined();
		expect(transformedSourceIsInvalid('ok.js', transformed?.code ?? '')).toBe(false);
	});

	test('instrumented ESM and TypeScript stay accepted', () => {
		const esm = transformSource('export function add(a, b) { return a + b; }\n', {
			filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/verify-esm.js'),
		});
		expect(esm).toBeDefined();
		expect(transformedSourceIsInvalid('esm.js', esm?.code ?? '')).toBe(false);

		const typed = transformSource(
			'export const checkout = async (quantity: number): Promise<number> => quantity * 21;\n',
			{
				filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/verify-ok.ts'),
			},
		);
		expect(typed).toBeDefined();
		expect(transformedSourceIsInvalid('ok.ts', typed?.code ?? '')).toBe(false);
	});

	test('decorated methods stay accepted', () => {
		const legacy = transformSource(
			`const wrap = (_t: object, _n: string, d: PropertyDescriptor) => d;
class Calculator {
  @wrap
  async add(left: number, right: number) {
    await Promise.resolve();
    return left + right;
  }
}
`,
			{
				filePath: resolve('fixtures/auto-instrumentation/src/decorators.ts'),
			},
		);
		expect(legacy).toBeDefined();

		const standard = transformSource(
			`const wrap = <This, A extends unknown[], R>(
  original: (this: This, ...args: A) => R,
  _context: ClassMethodDecoratorContext<This, (this: This, ...args: A) => R>,
) => original;
class Calculator {
  @wrap
  async add(left: number, right: number) {
    await Promise.resolve();
    return left + right;
  }
}
`,
			{
				filePath: resolve('fixtures/auto-instrumentation/standard/src/standard-decorators.ts'),
			},
		);
		expect(standard).toBeDefined();
	});

	test('top-level await modules stay accepted', () => {
		const source = `import { RasputinInit } from '@rasputin-ai/node';
const loadUser = (id: string) => ({ id, plan: 'pro' });
const checkout = async () => {
	const user = loadUser('user-1');
	await Promise.resolve();
	throw new Error(\`AUTO_GENERIC_PROBE:\${user.id}\`);
};
try {
	await checkout();
} catch (error) {
	void error;
}
await Promise.resolve();
`;
		const transformed = transformSource(source, {
			filePath: resolve('fixtures/auto-instrumentation/src/generic.ts'),
		});
		expect(transformed).toBeDefined();
	});

	test('shebang scripts stay accepted', () => {
		const transformed = transformSource(
			'#!/usr/bin/env node\n"use strict";\nconst add = (a, b) => a + b;\n',
			{
				filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/shebang.js'),
			},
		);
		expect(transformed).toBeDefined();
		expect(transformed?.code.startsWith('#!/usr/bin/env node\n')).toBeTrue();
	});

	test('refuses identifier-glued instrumentation tokens', () => {
		expect(
			transformedSourceIsInvalid('glued.js', 'function q(){return__rasputinH__.leave((!0))}'),
		).toBe(true);
		expect(
			transformedSourceIsInvalid(
				'glued-await.js',
				'async function f(x){return __rasputinH__.resume(await__rasputinH__.suspend(x))}',
			),
		).toBe(true);
	});

	test('refuses an unterminated rewritten bare return', () => {
		expect(
			transformedSourceIsInvalid(
				'unterminated.js',
				'function q(x){if(!x)return __rasputinH__.leave()\n(x.n)}',
			),
		).toBe(true);
		expect(
			transformedSourceIsInvalid(
				'terminated.js',
				'function q(x){if(!x)return __rasputinH__.leave();\n(x.n)}',
			),
		).toBe(false);
		expect(
			transformedSourceIsInvalid('wrapped.js', 'function q(x){return __rasputinH__.leave((x))}'),
		).toBe(false);
	});

	test('accepts common ESM, JSX, TSX, and script forms the SDK instruments', () => {
		const fixtures: Array<{ fileName: string; source: string }> = [
			{
				fileName: 'default-object.mjs',
				source: 'export default { port: 3000, fetch() { return 1 } }\n',
			},
			{
				fileName: 'default-anon-fn.mjs',
				source: 'export default function (x) { return x + 1 }\n',
			},
			{
				fileName: 'default-anon-class.mjs',
				source: 'export default class { run(x) { return x } }\n',
			},
			{
				fileName: 'export-star.mjs',
				source: 'export * from "./peer.mjs"\nfunction f(){return 1}\n',
			},
			{
				fileName: 'export-named-from.mjs',
				source: "export { b as c } from './b.js'\nexport function f(){ return 1 }\n",
			},
			{
				fileName: 'import-attr.mjs',
				source:
					'import data from "./data.json" with { type: "json" }\nexport function f(){return data}\n',
			},
			{ fileName: 'page.jsx', source: 'export function Page(p) { return <div>{p.name}</div> }\n' },
			{
				fileName: 'page.tsx',
				source: 'export function Page(p: { name: string }) { return <div>{p.name}</div> }\n',
			},
			{
				fileName: 'decorators.ts',
				source: `function wrap(_t: object, _n: string, d: PropertyDescriptor) { return d; }
class Calculator {
  @wrap
  add(left: number, right: number) { return left + right; }
}
`,
			},
			{
				fileName: 'shebang.js',
				source: '#!/usr/bin/env node\n"use strict";\nconst add = (a, b) => a + b;\n',
			},
			{
				fileName: 'top-level-await.mjs',
				source: 'const f = async (x) => x + 1;\nawait f(1);\nexport function g(){return 2}\n',
			},
			{
				fileName: 'directive-no-semi.mjs',
				source: "function a(){\n  'use strict'\n  return 1\n}\nexport const run = () => a()\n",
			},
		];
		for (const item of fixtures) {
			const transformed = transformSource(item.source, {
				filePath: resolve(`packages/node/tests/auto-instrumentation/fixtures/${item.fileName}`),
			});
			expect(transformed, item.fileName).toBeDefined();
			expect(
				transformedSourceIsInvalid(item.fileName, transformed?.code ?? ''),
				item.fileName,
			).toBe(false);
		}
	});

	test('still refuses invalid transformed labels', () => {
		const invalid = `
async function labeled(items) {
  outer: __rasputinH__.suspend();
  try {
    for await (const x of items) {
      if (x === 2) continue outer;
    }
  } finally {
    __rasputinH__.resume();
  }
}
`;
		expect(transformedSourceIsInvalid('bad-label.js', invalid)).toBe(true);
	});

	test('logs a verification refusal when RASPUTIN_DEBUG=1', () => {
		const previous = process.env.RASPUTIN_DEBUG;
		const lines: string[] = [];
		const original = console.info;
		process.env.RASPUTIN_DEBUG = '1';
		console.info = (message?: unknown) => {
			if (typeof message === 'string') lines.push(message);
		};
		try {
			expect(
				transformSource('function ok() { return 1; }\n<<<', {
					filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/debug-refuse.js'),
				}),
			).toBeUndefined();
			expect(lines.some((line) => line.includes('skipped instrumentation'))).toBe(true);
		} finally {
			console.info = original;
			if (previous === undefined) delete process.env.RASPUTIN_DEBUG;
			else process.env.RASPUTIN_DEBUG = previous;
		}
	});

	test('runtime cache path refuses invalid grammar by default', () => {
		const previous = process.env.RASPUTIN_VERIFY_TRANSFORM;
		delete process.env.RASPUTIN_VERIFY_TRANSFORM;
		try {
			expect(
				transformSource('function ok() { return 1; }\n<<<', {
					filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/verify-cached.js'),
				}),
			).toBeUndefined();
			expect(
				transformSourceCached('function ok() { return 1; }\n<<<', {
					filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/verify-cached.js'),
				}),
			).toBeUndefined();
		} finally {
			if (previous === undefined) delete process.env.RASPUTIN_VERIFY_TRANSFORM;
			else process.env.RASPUTIN_VERIFY_TRANSFORM = previous;
		}
	});
});
