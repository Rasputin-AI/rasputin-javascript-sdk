import { $ } from 'bun';
import { PUBLISHABLE_PACKAGES, packageDir, readPackageJson, SDK_ROOT } from './sdk-packages';
import { uncleanPublishTreeError } from './unclean-publish-tree';

const distTagFor = (version: string) => (version.includes('-') ? 'beta' : 'latest');

const otpFlag = process.argv.find((arg) => arg.startsWith('--otp='));
const otp = otpFlag?.slice('--otp='.length);

const allowDirty = process.argv.includes('--allow-dirty');
if (!allowDirty) {
	const porcelain = (await $`git status --porcelain`.cwd(SDK_ROOT).quiet()).stdout.toString();
	const dirtyError = uncleanPublishTreeError(porcelain);
	if (dirtyError) {
		console.error(dirtyError);
		process.exit(1);
	}
}

const npmHasVersion = async (pkgName: string, version: string): Promise<boolean> => {
	const listed = await $`npm view ${pkgName}@${version} version`.cwd(SDK_ROOT).nothrow().quiet();
	return listed.exitCode === 0 && listed.stdout.toString().trim() === version;
};

for (const name of PUBLISHABLE_PACKAGES) {
	const dir = packageDir(name);
	const { name: pkgName, version } = readPackageJson(name);
	if (await npmHasVersion(pkgName, version)) {
		console.log(`${pkgName}@${version} already on npm, skipping`);
		continue;
	}
	const distTag = distTagFor(version);
	console.log(`Publishing ${pkgName}@${version} with tag ${distTag}…`);
	if (otp) {
		await $`npm publish --access public --tag ${distTag} --otp ${otp}`.cwd(dir);
	} else {
		await $`npm publish --access public --tag ${distTag}`.cwd(dir);
	}
}

console.log('SDK packages published');
