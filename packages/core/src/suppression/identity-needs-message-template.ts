/**
 * ⚠️ FINGERPRINT IDENTITY LOCKSTEP — byte-identical to
 * `packages/~core/lib/identity-needs-message-template.ts`.
 * SDK copy — no ~core dependency at publish time.
 * Changing one side splits burst buckets from server groups.
 */
export const identityNeedsMessageTemplate = (
	type: string,
	code: string | null | undefined,
): boolean => {
	if (code != null && code !== '') return false;
	return type === 'Error';
};
