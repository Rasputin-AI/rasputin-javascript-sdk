import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const contractPath = join(import.meta.dir, '../src/shared/server-runtime.ts');
const nodeAdapterPath = join(import.meta.dir, '../src/runtime/node.ts');
const rootEntryPath = join(import.meta.dir, '../src/index.ts');

describe('server-runtime contract', () => {
	test('contains no SvelteKit or Node adapter types', () => {
		const source = readFileSync(contractPath, 'utf8');
		expect(source).not.toMatch(/@sveltejs\/kit/);
		expect(source).not.toMatch(/RequestEvent/);
		expect(source).not.toMatch(/HandleServerError/);
		expect(source).not.toMatch(/projectApiKey/);
		expect(source).not.toMatch(/@rasputin-ai\/node/);
		expect(source).not.toMatch(/node:async_hooks/);
	});

	test('Node adapter does not import SvelteKit', () => {
		const source = readFileSync(nodeAdapterPath, 'utf8');
		expect(source).not.toMatch(/@sveltejs\/kit/);
		expect(source).not.toMatch(/\$app\//);
		expect(source).not.toMatch(/RequestEvent/);
	});

	test('root entry cannot pull the browser SDK into the server graph', () => {
		const source = readFileSync(rootEntryPath, 'utf8');
		expect(source).not.toMatch(/@rasputin-ai\/browser/);
		expect(source).not.toMatch(/client\/hooks/);
		expect(source).not.toMatch(/rasputinClientHooks/);
	});
});
