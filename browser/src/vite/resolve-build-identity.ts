import { randomUUID } from 'node:crypto';

export const isGitSha = (value: string): boolean => /^[0-9a-f]{7,40}$/i.test(value.trim());

export const createBrowserCompileId = (): string => `b_${randomUUID()}`;

export const normalizeExplicitCompileId = (value: string | undefined): string => {
	if (typeof value !== 'string') return '';
	const trimmed = value.trim();
	if (!trimmed) return '';
	if (isGitSha(trimmed)) return '';
	return trimmed;
};
