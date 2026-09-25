import { $ } from 'bun';
import { nextBetaVersion } from './next-beta-version';
import { readPackageJson, SDK_ROOT } from './sdk-packages';

const PRE_RELEASE = /^\d+\.\d+\.\d+-(?:alpha|beta|rc)\.\d+$/;

const requestedVersion = (arg: string | undefined): string | undefined => {
	if (!arg || arg.startsWith('--')) return undefined;
	if (PRE_RELEASE.test(arg)) return arg;
	throw new Error('usage: publish-beta.ts [x.y.z-beta.N] [--otp=123456]');
};

const otpFlag = process.argv.find((arg) => arg.startsWith('--otp='));

const publishedCoreVersions = async (): Promise<string[]> => {
	const listed = await $`npm view @rasputin-ai/core versions --json`
		.cwd(SDK_ROOT)
		.nothrow()
		.quiet();
	if (listed.exitCode !== 0) {
		console.warn(
			'Could not read published versions from npm; choosing the next local beta. If publish fails with a version conflict, pass an explicit x.y.z-beta.N.',
		);
		return [];
	}

	const parsed = JSON.parse(listed.stdout.toString()) as string | string[];
	return Array.isArray(parsed) ? parsed : [parsed];
};

const original = readPackageJson('core').version;
const version =
	requestedVersion(process.argv[2]) ?? nextBetaVersion(original, await publishedCoreVersions());

console.log(`Publishing SDK ${version} with npm tag beta…`);
console.warn(
	'Beta publish allows a dirty working tree so you can test uncommitted work. npm will still record gitHead from HEAD.',
);

await $`bun scripts/bump-sdk-version.ts ${version}`.cwd(SDK_ROOT);
try {
	if (otpFlag) {
		await $`bun scripts/publish-packages.ts --allow-dirty ${otpFlag}`.cwd(SDK_ROOT);
	} else {
		await $`bun scripts/publish-packages.ts --allow-dirty`.cwd(SDK_ROOT);
	}
} finally {
	await $`bun scripts/bump-sdk-version.ts ${original}`.cwd(SDK_ROOT);
}

console.log(
	`Published @rasputin-ai/*@${version} (npm tag beta). Local versions restored to ${original}.`,
);
console.log(`Install with: bun add @rasputin-ai/node@${version}`);
