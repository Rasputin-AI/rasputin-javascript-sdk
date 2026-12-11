import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';

/**
 * `registry` is evaluated first and calls `label` while the body of `config` has not run yet. That is
 * legal because function declarations are hoisted, so the injected setup has to be hoisted too.
 */
const files = {
	'serve.mjs': `
		import { label } from './config.mjs';
		import { registry } from './registry.mjs';
		console.log(label(), registry);
	`,
	'config.mjs': `
		import { registry } from './registry.mjs';
		export function label() { return 'ok'; }
		export const seen = () => registry;
	`,
	'registry.mjs': `
		import { label } from './config.mjs';
		export const registry = label();
	`,
};

const directory = mkdtempSync(join(tmpdir(), 'rasputin-circular-import-'));

afterAll(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe('circular imports', () => {
	test('an instrumented function can run before its module body', () => {
		for (const [name, source] of Object.entries(files)) {
			const filePath = join(directory, name);
			const transformed = transformSource(source, { filePath });

			// A refused transform would leave the source untouched and pass for the wrong reason.
			for (const instrumented of transformed?.delta.functions ?? []) {
				expect(instrumented.instrumented).toBe(true);
			}

			writeFileSync(filePath, transformed?.code ?? source);
		}

		expect(transformSource(files['config.mjs'], { filePath: 'config.mjs' })?.code).toContain(
			'.enter(',
		);

		for (const runtime of ['node', process.execPath]) {
			const result = Bun.spawnSync([runtime, join(directory, 'serve.mjs')]);

			expect(result.stderr.toString()).toBe('');
			expect(result.stdout.toString().trim()).toBe('ok ok');
		}
	});
});
