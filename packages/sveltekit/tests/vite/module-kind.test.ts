import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { isApplicationJsPath, isCompiledSveltePath } from '../../src/vite/module-kind';

const packagesRoot = resolve(import.meta.dir, '../../..');
const sveltekitIndex = resolve(packagesRoot, 'sveltekit/src/index.ts');
const sveltekitWidget = resolve(packagesRoot, 'sveltekit/src/internal/Widget.svelte');

describe('sveltekit module ownership', () => {
	test('application JS excludes framework, SDK, and Svelte files', () => {
		expect(isApplicationJsPath(resolve(import.meta.dir, 'probe-app.ts'))).toBe(true);
		expect(isApplicationJsPath('/apps/web/src/routes/+page.server.ts')).toBe(true);
		expect(isApplicationJsPath(sveltekitIndex)).toBe(false);
		expect(isApplicationJsPath('/app/node_modules/@rasputin-ai/node/dist/internal.js')).toBe(false);
		expect(isApplicationJsPath('/apps/web/src/routes/+page.svelte')).toBe(false);
		expect(isApplicationJsPath('C:/apps/web/src/browser/src/index.ts')).toBe(true);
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
