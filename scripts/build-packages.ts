import { join } from 'node:path';
import { $ } from 'bun';
import { PUBLISHABLE_PACKAGES, packageDir } from './sdk-packages';

const build = join(import.meta.dir, 'build-package.ts');

for (const name of PUBLISHABLE_PACKAGES) {
	const dir = packageDir(name);
	console.log(`building @rasputin-ai/${name}…`);
	await $`bun ${build} ${dir}`;
}

console.log('sdk packages built');
