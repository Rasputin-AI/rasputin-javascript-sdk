import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type DetectReleaseOptions = {
	/** Explicit release (e.g. from RasputinInit). Wins over env when a valid SHA. */
	release?: string;
	/** Defaults to `process.env` — override in tests. */
	env?: Record<string, string | undefined>;
	/** Directory to probe for `.git` — defaults to `process.cwd()`. Override in tests. */
	cwd?: string;
};

const ENV_KEYS = [
	'RASPUTIN_RELEASE',
	'VERCEL_GIT_COMMIT_SHA',
	'RAILWAY_GIT_COMMIT_SHA',
	'RENDER_GIT_COMMIT',
	'COMMIT_REF',
	'CF_PAGES_COMMIT_SHA',
	'HEROKU_SLUG_COMMIT',
	'GIT_COMMIT',
	'COMMIT_SHA',
	'GIT_SHA',
] as const;

const SHA_RE = /^[0-9a-f]{7,40}$/i;

const isSha = (value: string): boolean => SHA_RE.test(value);

const warnInvalid = (source: string, value: string) => {
	console.warn(
		`[rasputin] Ignoring invalid release from ${source}: "${value}". ` +
			'Expected a git commit SHA (7–40 hex characters).',
	);
};

/**
 * Read the commit SHA from `.git` under `cwd`.
 * Covers bare VMs, git-pull deploys, and local dev. Silent when `.git` is absent (Docker).
 */
const readGitHead = (cwd: string): string | undefined => {
	try {
		const gitDir = join(cwd, '.git');
		const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
		if (isSha(head)) return head;

		const ref = head.replace(/^ref:\s*/, '');
		try {
			const sha = readFileSync(join(gitDir, ref), 'utf8').trim();
			return isSha(sha) ? sha : undefined;
		} catch {
			const packed = readFileSync(join(gitDir, 'packed-refs'), 'utf8');
			const match = packed.match(new RegExp(`^([0-9a-f]{40}) ${ref}$`, 'm'));
			return match?.[1];
		}
	} catch {
		return undefined;
	}
};

/**
 * Resolve the deploy release / commit SHA.
 * Order: explicit option → `RASPUTIN_RELEASE` / platform env → `.git` HEAD → undefined (warns).
 * Non-SHA values are skipped with a warning so ancestry checks never see `v1.2.3` or branch names.
 */
export const detectRelease = (options: DetectReleaseOptions = {}): string | undefined => {
	const explicit = options.release?.trim();
	if (explicit) {
		if (isSha(explicit)) return explicit;
		warnInvalid('release option', explicit);
	}

	const env = options.env ?? process.env;
	for (const key of ENV_KEYS) {
		const value = env[key]?.trim();
		if (!value) continue;
		if (isSha(value)) return value;
		warnInvalid(key, value);
	}

	const fromGit = readGitHead(options.cwd ?? process.cwd());
	if (fromGit) return fromGit;

	console.warn(
		'[rasputin] No release detected. Set `RASPUTIN_RELEASE` to your git commit SHA, ' +
			'pass `release` in RasputinInit, or deploy on a platform that exposes a commit SHA env var ' +
			'(e.g. VERCEL_GIT_COMMIT_SHA). Events are not sent without a release.',
	);

	return undefined;
};
