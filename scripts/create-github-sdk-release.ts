import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { readPackageJson, SDK_ROOT } from './sdk-packages';
import { sdkReleaseTag } from './sdk-release-detect';

export type GithubFetcher = (
	url: string,
	init?: {
		method?: string;
		headers: Record<string, string>;
		body?: string;
	},
) => Promise<{ status: number; text: () => Promise<string> }>;

type CreateGithubSdkReleaseResult = 'created' | 'exists';

const githubHeaders = (token: string): Record<string, string> => ({
	Accept: 'application/vnd.github+json',
	Authorization: `Bearer ${token}`,
	'X-GitHub-Api-Version': '2022-11-28',
	'User-Agent': 'rasputin-javascript-sdk',
});

export const extractReleaseNotes = (changelog: string, version: string): string => {
	const heading = `## ${version}`;
	const lines = changelog.split('\n');
	const start = lines.findIndex((line) => line.trim() === heading);
	if (start === -1) return '';
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => line.startsWith('## '));
	return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
};

const releaseAlreadyExists = (body: string): boolean => {
	try {
		const parsed: unknown = JSON.parse(body);
		if (typeof parsed !== 'object' || parsed === null || !('errors' in parsed)) return false;
		const errors = parsed.errors;
		if (!Array.isArray(errors)) return false;
		return errors.some(
			(error) =>
				typeof error === 'object' &&
				error !== null &&
				'code' in error &&
				error.code === 'already_exists',
		);
	} catch {
		return false;
	}
};

const defaultFetch: GithubFetcher = async (url, init) => {
	const response = await fetch(url, init);
	return { status: response.status, text: () => response.text() };
};

export const createGithubSdkRelease = async (options: {
	version: string;
	tag: string;
	notes: string;
	repository: string;
	token: string;
	targetCommitish: string;
	fetchImpl?: GithubFetcher;
}): Promise<CreateGithubSdkReleaseResult> => {
	const fetchImpl = options.fetchImpl ?? defaultFetch;
	const headers = githubHeaders(options.token);
	const releaseUrl = `https://api.github.com/repos/${options.repository}/releases/tags/${options.tag}`;

	const existing = await fetchImpl(releaseUrl, { headers });
	if (existing.status === 200) return 'exists';
	if (existing.status !== 404) {
		throw new Error(
			`failed to check GitHub Release ${options.tag}: ${existing.status} ${await existing.text()}`,
		);
	}

	const created = await fetchImpl(`https://api.github.com/repos/${options.repository}/releases`, {
		method: 'POST',
		headers: { ...headers, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			tag_name: options.tag,
			name: options.tag,
			body: options.notes,
			target_commitish: options.targetCommitish,
			prerelease: options.version.includes('-'),
		}),
	});

	if (created.status === 201) return 'created';
	const body = await created.text();
	if (created.status === 422 && releaseAlreadyExists(body)) return 'exists';
	throw new Error(`failed to create GitHub Release ${options.tag}: ${created.status} ${body}`);
};

export const githubReleaseAuthFromEnv = (): { token: string; repository: string } | undefined => {
	const token = process.env.GH_RELEASE_TOKEN ?? process.env.GITHUB_TOKEN;
	const repository = process.env.SDK_GITHUB_REPOSITORY ?? process.env.GITHUB_REPOSITORY;
	if (!token || !repository) return undefined;
	return { token, repository };
};

export const publishGithubSdkReleaseFromEnv = async (
	version: string,
	tag: string,
): Promise<CreateGithubSdkReleaseResult> => {
	const auth = githubReleaseAuthFromEnv();
	if (!auth) {
		throw new Error(
			'SDK_GITHUB_REPOSITORY (or GITHUB_REPOSITORY) and GH_RELEASE_TOKEN (or GITHUB_TOKEN) are required to create a GitHub Release',
		);
	}

	const notes = extractReleaseNotes(readFileSync(join(SDK_ROOT, 'CHANGELOG.md'), 'utf8'), version);
	const targetCommitish = (await $`git rev-parse HEAD`.cwd(SDK_ROOT).text()).trim();
	return createGithubSdkRelease({
		version,
		tag,
		notes,
		repository: auth.repository,
		token: auth.token,
		targetCommitish,
	});
};

if (import.meta.main) {
	const version = readPackageJson('core').version;
	const tag = sdkReleaseTag(version);
	const result = await publishGithubSdkReleaseFromEnv(version, tag);
	console.log(
		result === 'exists' ? `GitHub Release ${tag} already exists` : `Created GitHub Release ${tag}`,
	);
}
