import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const RELEASE_ENV_KEYS = [
	'RASPUTIN_RELEASE',
	'GITHUB_SHA',
	'CI_COMMIT_SHA',
	'VERCEL_GIT_COMMIT_SHA',
	'CF_PAGES_COMMIT_SHA',
	'COMMIT_REF',
	'SOURCE_VERSION',
];

export const isGitSha = (value: string): boolean => /^[0-9a-f]{7,40}$/i.test(value.trim());

const hexSha = (value: string): string | undefined => {
	const trimmed = value.trim();
	if (!isGitSha(trimmed)) return undefined;
	return trimmed.toLowerCase();
};

const fromReleaseEnv = (): string | undefined => {
	for (const key of RELEASE_ENV_KEYS) {
		const value = process.env[key];
		if (typeof value !== 'string' || !value.trim()) continue;
		const sha = hexSha(value);
		if (sha) return sha;
	}
	return undefined;
};

const fromGit = (cwd: string): string | undefined => {
	try {
		const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		});
		return hexSha(sha);
	} catch {
		return undefined;
	}
};

export const createBrowserCompileId = (): string => `b_${randomUUID()}`;

export const normalizeExplicitCompileId = (value: string | undefined): string => {
	if (typeof value !== 'string') return '';
	const trimmed = value.trim();
	if (!trimmed) return '';
	if (isGitSha(trimmed)) return '';
	return trimmed;
};

export const resolveReleaseIdentity = (input: {
	explicit?: string;
	projectRoot: string;
}): string => {
	const explicit =
		typeof input.explicit === 'string' ? (hexSha(input.explicit) ?? input.explicit.trim()) : '';
	if (explicit) return explicit;
	return fromReleaseEnv() ?? fromGit(input.projectRoot) ?? '';
};
