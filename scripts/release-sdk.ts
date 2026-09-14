import { $ } from 'bun';
import { readPackageJson } from './sdk-packages';
import { isSdkVersionRelease, listVersionCommitFiles, sdkReleaseTag } from './sdk-release-detect';

const changedFiles = await listVersionCommitFiles();

if (!isSdkVersionRelease(changedFiles)) {
	console.log('No SDK release in this version commit, skipping');
	process.exit(0);
}

const version = readPackageJson('core').version;
const tag = sdkReleaseTag(version);

console.log(`Releasing SDK ${version}…`);

await $`bun run version:check`;
await $`bun run test:ci`;
await $`bun run fixtures`;
await $`bun install --frozen-lockfile`;
await $`bun run auto-instrumentation-fixtures`;
await $`bunx playwright install --with-deps chromium`.cwd('pack-smoke');
await $`bun run pack-smoke`;
await $`bun run pack-check`;
await $`bun scripts/publish-packages.ts`;

const listed = await $`git tag -l ${tag}`.quiet().nothrow();
if (listed.stdout.toString().trim() !== tag) {
	await $`git config user.name github-actions[bot]`;
	await $`git config user.email github-actions[bot]@users.noreply.github.com`;
	await $`git tag ${tag}`;
}

const remote = await $`git ls-remote --tags origin refs/tags/${tag}`.quiet().nothrow();
if (!remote.stdout.toString().trim()) {
	const repository = process.env.GITHUB_REPOSITORY;
	const releaseToken = process.env.GH_RELEASE_TOKEN;
	if (releaseToken && repository) {
		await $`git push https://x-access-token:${releaseToken}@github.com/${repository}.git ${tag}`;
	} else {
		await $`git push origin ${tag}`;
	}
}

console.log(`SDK ${version} published (${tag})`);
