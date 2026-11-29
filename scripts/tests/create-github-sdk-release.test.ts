import { describe, expect, test } from 'bun:test';
import {
	createGithubSdkRelease,
	extractReleaseNotes,
	type GithubFetcher,
	githubReleaseAuthFromEnv,
} from '../create-github-sdk-release';

const changelog = `# @rasputin-ai/core

## 0.16.0

### Minor Changes

- abc: First change.

## 0.15.1

### Patch Changes

- def: Patch.

## 0.15.0
`;

describe('extractReleaseNotes', () => {
	test('returns the matching version section without the following heading', () => {
		expect(extractReleaseNotes(changelog, '0.16.0')).toBe(`### Minor Changes

- abc: First change.`);
		expect(extractReleaseNotes(changelog, '0.15.1')).toBe(`### Patch Changes

- def: Patch.`);
	});

	test('does not treat a longer prerelease heading as the same version', () => {
		const withPrerelease = `## 0.16.0-beta.1

beta notes

## 0.16.0

stable notes
`;
		expect(extractReleaseNotes(withPrerelease, '0.16.0')).toBe('stable notes');
		expect(extractReleaseNotes(withPrerelease, '0.16.0-beta.1')).toBe('beta notes');
	});

	test('returns an empty string when the version is missing or has no notes', () => {
		expect(extractReleaseNotes(changelog, '9.9.9')).toBe('');
		expect(extractReleaseNotes('## 0.12.1\n\n## 0.12.0\n\nnotes\n', '0.12.1')).toBe('');
	});
});

describe('createGithubSdkRelease', () => {
	const base = {
		version: '0.16.0',
		tag: 'sdk-v0.16.0',
		notes: 'notes',
		repository: 'Rasputin-AI/rasputin-javascript-sdk',
		token: 'token',
		targetCommitish: 'abc123',
	};

	test('skips creation when the GitHub Release already exists', async () => {
		const fetchImpl: GithubFetcher = async () => ({ status: 200, text: async () => '' });
		expect(await createGithubSdkRelease({ ...base, fetchImpl })).toBe('exists');
	});

	test('creates a GitHub Release when the tag has no release', async () => {
		const calls: Array<{ url: string; method?: string; body?: string }> = [];
		const fetchImpl: GithubFetcher = async (url, init) => {
			calls.push({ url, method: init?.method, body: init?.body });
			if (url.endsWith('/releases/tags/sdk-v0.16.0')) {
				return { status: 404, text: async () => 'Not Found' };
			}
			return { status: 201, text: async () => '{"id":1}' };
		};

		expect(await createGithubSdkRelease({ ...base, fetchImpl })).toBe('created');
		expect(calls[1]?.url).toBe(
			'https://api.github.com/repos/Rasputin-AI/rasputin-javascript-sdk/releases',
		);
		expect(calls[1]?.method).toBe('POST');
		expect(calls[1]?.body).toContain('"tag_name":"sdk-v0.16.0"');
		expect(calls[1]?.body).toContain('"prerelease":false');
		expect(calls[1]?.body).toContain('"target_commitish":"abc123"');
	});

	test('marks prerelease versions on the GitHub Release', async () => {
		let body = '';
		const fetchImpl: GithubFetcher = async (_url, init) => {
			if (init?.body) body = init.body;
			return { status: init?.method === 'POST' ? 201 : 404, text: async () => '' };
		};

		await createGithubSdkRelease({
			...base,
			version: '0.16.0-beta.1',
			tag: 'sdk-v0.16.0-beta.1',
			fetchImpl,
		});
		expect(body).toContain('"prerelease":true');
	});

	test('treats a concurrent already_exists response as exists', async () => {
		const fetchImpl: GithubFetcher = async (_url, init) => {
			if (init?.method === 'POST') {
				return {
					status: 422,
					text: async () =>
						JSON.stringify({
							message: 'Validation Failed',
							errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }],
						}),
				};
			}
			return { status: 404, text: async () => 'Not Found' };
		};

		expect(await createGithubSdkRelease({ ...base, fetchImpl })).toBe('exists');
	});

	test('throws when GitHub rejects the release check or create', async () => {
		const failingCheck: GithubFetcher = async () => ({
			status: 500,
			text: async () => 'boom',
		});
		await expect(createGithubSdkRelease({ ...base, fetchImpl: failingCheck })).rejects.toThrow(
			'sdk-v0.16.0',
		);

		const failingCreate: GithubFetcher = async (_url, init) => {
			if (init?.method === 'POST') return { status: 401, text: async () => 'bad token' };
			return { status: 404, text: async () => 'Not Found' };
		};
		await expect(createGithubSdkRelease({ ...base, fetchImpl: failingCreate })).rejects.toThrow(
			'bad token',
		);
	});
});

describe('githubReleaseAuthFromEnv', () => {
	const keys = [
		'GH_RELEASE_TOKEN',
		'GITHUB_TOKEN',
		'SDK_GITHUB_REPOSITORY',
		'GITHUB_REPOSITORY',
	] as const;
	const previous: Partial<Record<(typeof keys)[number], string | undefined>> = {};

	const setEnv = (vars: Partial<Record<(typeof keys)[number], string | undefined>>) => {
		for (const key of keys) {
			const value = vars[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};

	test('prefers GH_RELEASE_TOKEN and SDK_GITHUB_REPOSITORY over Actions defaults', () => {
		for (const key of keys) previous[key] = process.env[key];
		try {
			setEnv({
				GH_RELEASE_TOKEN: 'release-token',
				GITHUB_TOKEN: 'actions-token',
				SDK_GITHUB_REPOSITORY: 'Rasputin-AI/rasputin-javascript-sdk',
				GITHUB_REPOSITORY: 'Rasputin-AI/rasputin-deploy',
			});
			expect(githubReleaseAuthFromEnv()).toEqual({
				token: 'release-token',
				repository: 'Rasputin-AI/rasputin-javascript-sdk',
			});
		} finally {
			setEnv(previous);
		}
	});

	test('falls back to GITHUB_TOKEN and GITHUB_REPOSITORY', () => {
		for (const key of keys) previous[key] = process.env[key];
		try {
			setEnv({
				GH_RELEASE_TOKEN: undefined,
				GITHUB_TOKEN: 'actions-token',
				SDK_GITHUB_REPOSITORY: undefined,
				GITHUB_REPOSITORY: 'Rasputin-AI/rasputin-javascript-sdk',
			});
			expect(githubReleaseAuthFromEnv()).toEqual({
				token: 'actions-token',
				repository: 'Rasputin-AI/rasputin-javascript-sdk',
			});
		} finally {
			setEnv(previous);
		}
	});

	test('returns undefined when token or repository is missing', () => {
		for (const key of keys) previous[key] = process.env[key];
		try {
			setEnv({
				GH_RELEASE_TOKEN: undefined,
				GITHUB_TOKEN: undefined,
				SDK_GITHUB_REPOSITORY: undefined,
				GITHUB_REPOSITORY: 'Rasputin-AI/rasputin-javascript-sdk',
			});
			expect(githubReleaseAuthFromEnv()).toBeUndefined();
		} finally {
			setEnv(previous);
		}
	});
});
