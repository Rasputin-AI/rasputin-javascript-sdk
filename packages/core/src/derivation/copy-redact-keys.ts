/** Copied at init and sent on every ingest batch. Server matching stays authoritative. */
export const MAX_REDACT_KEYS = 256;
export const MAX_REDACT_KEY_LENGTH = 128;

export const copyRedactKeys = (keys: readonly string[] | undefined): string[] | undefined => {
	if (!keys?.length) return undefined;
	const copied: string[] = [];
	for (const key of keys) {
		if (typeof key === 'string' && key.length > 0) copied.push(key);
	}
	return copied.length > 0 ? copied : undefined;
};
