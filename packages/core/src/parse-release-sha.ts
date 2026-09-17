const SHA_RE = /^[0-9a-f]{7,40}$/i;

export const parseReleaseSha = (release?: string): string | undefined => {
	const trimmed = release?.trim();
	if (!trimmed) return undefined;
	if (SHA_RE.test(trimmed)) return trimmed;
	console.warn(
		`[rasputin] Ignoring invalid release: "${trimmed}". ` +
			'Expected a git commit SHA (7–40 hex characters).',
	);
	return undefined;
};
