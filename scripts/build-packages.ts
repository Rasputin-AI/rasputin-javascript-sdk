import { join } from 'node:path';
import { $ } from 'bun';

const sdkRoot = join(import.meta.dir, '..');
const build = join(import.meta.dir, 'build-package.ts');

for (const name of ['core', 'node', 'elysia', 'express', 'hono', 'sveltekit']) {
	const dir = join(sdkRoot, 'packages', name);
	console.log(`building @rasputin-ai/${name}…`);
	await $`bun ${build} ${dir}`;
}

console.log('sdk packages built');
