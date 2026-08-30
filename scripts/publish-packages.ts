import { $ } from 'bun';
import { PUBLISHABLE_PACKAGES, packageDir, readPackageJson } from './sdk-packages';

for (const name of PUBLISHABLE_PACKAGES) {
	const dir = packageDir(name);
	const { name: pkgName, version } = readPackageJson(name);
	console.log(`Publishing ${pkgName}@${version}…`);
	await $`npm publish --access public`.cwd(dir);
}

console.log('SDK packages published');
