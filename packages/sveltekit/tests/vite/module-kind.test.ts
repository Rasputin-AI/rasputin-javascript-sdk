import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { isBrowserClientEntry, isCompiledSveltePath } from '../../src/vite/module-kind';

const packagesRoot = resolve(import.meta.dir, '../../..');
const sveltekitHooks = resolve(packagesRoot, 'sveltekit/src/client/hooks.ts');
const sveltekitWidget = resolve(packagesRoot, 'sveltekit/src/internal/Widget.svelte');

describe('sveltekit module ownership', () => {
	test('only treats the client hooks entry as a browser identity injection point', () => {
		expect(isBrowserClientEntry('/pkg/src/client/hooks.ts')).toBe(false);
		expect(isBrowserClientEntry(resolve(packagesRoot, 'sveltekit/src/index.ts'))).toBe(false);
		expect(isBrowserClientEntry(sveltekitHooks)).toBe(true);
		expect(isBrowserClientEntry('/node_modules/@rasputin-ai/sveltekit/client')).toBe(true);
		expect(isBrowserClientEntry('C:/apps/web/src/browser/src/index.ts')).toBe(false);
		expect(isBrowserClientEntry('C:/repo/packages/sveltekit/src/client/hooks.ts')).toBe(false);
	});

	test('compiled Svelte inside Rasputin is not application code', () => {
		expect(isCompiledSveltePath(sveltekitWidget)).toBe(false);
		expect(
			isCompiledSveltePath('/app/node_modules/@rasputin-ai/sveltekit/dist/Widget.svelte'),
		).toBe(false);
		expect(isCompiledSveltePath('C:/apps/web/src/browser/src/Widget.svelte')).toBe(true);
		expect(isCompiledSveltePath('C:/repo/packages/sveltekit/src/internal/Widget.svelte')).toBe(
			true,
		);
		expect(isCompiledSveltePath('C:/apps/acme/packages/core/src/Widget.svelte')).toBe(true);
	});
});
