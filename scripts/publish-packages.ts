import { $ } from 'bun';
import { PUBLISHABLE_PACKAGES, packageDir, readPackageJson, SDK_ROOT } from './sdk-packages';
import { uncleanPublishTreeError } from './unclean-publish-tree';

const distTagFor = (version: string) => (version.includes('-') ? 'beta' : 'latest');

const porcelain = (await $`git status --porcelain`.cwd(SDK_ROOT).quiet()).stdout.toString();
const dirtyError = uncleanPublishTreeError(porcelain);
if (dirtyError) {
	console.error(dirtyError);
	process.exit(1);
}

for (const name of PUBLISHABLE_PACKAGES) {
	const dir = packageDir(name);
	const { name: pkgName, version } = readPackageJson(name);
	const distTag = distTagFor(version);
	console.log(`Publishing ${pkgName}@${version} with tag ${distTag}…`);
	await $`npm publish --access public --tag ${distTag}`.cwd(dir);
}

console.log('SDK packages published');
