import { join } from 'node:path';
import { $ } from 'bun';
import {
	githubReleaseAuthFromEnv,
	publishGithubSdkReleaseFromEnv,
} from './create-github-sdk-release';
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
await $`bun ${join(import.meta.dir, '../fixtures/scripts/restore-workspace-sdk-links.ts')}`;
await $`bun run auto-instrumentation-fixtures`;
await $`bun run pack-smoke`;
await $`bun run pack-check`;
await import('./publish-packages.ts');

if (githubReleaseAuthFromEnv()) {
	const result = await publishGithubSdkReleaseFromEnv(version, tag);
	console.log(
		result === 'exists' ? `GitHub Release ${tag} already exists` : `Created GitHub Release ${tag}`,
	);
} else if (process.env.GITHUB_ACTIONS) {
	throw new Error('GITHUB_TOKEN is required to create a GitHub Release');
} else {
	const listed = await $`git tag -l ${tag}`.quiet().nothrow();
	if (listed.stdout.toString().trim() !== tag) {
		await $`git config user.name github-actions[bot]`;
		await $`git config user.email github-actions[bot]@users.noreply.github.com`;
		await $`git tag ${tag}`;
	}

	const remote = await $`git ls-remote --tags origin refs/tags/${tag}`.quiet().nothrow();
	if (!remote.stdout.toString().trim()) {
		await $`git push origin ${tag}`;
	}
}

console.log(`SDK ${version} published (${tag})`);
