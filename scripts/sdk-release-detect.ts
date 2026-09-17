import { $ } from 'bun';
import { readPackageJson } from './sdk-packages';

export const listVersionCommitFiles = async (): Promise<string[]> =>
	(await $`git diff-tree -m --no-commit-id --name-only -r HEAD`.text()).split('\n').filter(Boolean);

export const isSdkVersionRelease = (changedFiles: string[]): boolean =>
	changedFiles.some((file) => file.startsWith('packages/core/CHANGELOG.md'));

export const sdkReleaseTag = (version = readPackageJson('core').version): string =>
	`sdk-v${version}`;
