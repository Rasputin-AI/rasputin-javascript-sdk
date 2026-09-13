export const DSN_PUBLIC_KEY_PREFIX = 'rdn_';

export type ParsedDsn = {
	publicKey: string;
	apiUrl: string;
	projectId: string;
};

export const parseDsn = (value: string | undefined): ParsedDsn | null => {
	const trimmed = typeof value === 'string' ? value.trim() : '';
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed);
		const publicKey = decodeURIComponent(url.username);
		if (!publicKey.startsWith(DSN_PUBLIC_KEY_PREFIX)) return null;
		if (!url.host) return null;
		const projectId = url.pathname.replace(/^\/+|\/+$/g, '').split('/')[0] ?? '';
		if (!projectId) return null;
		return {
			publicKey,
			apiUrl: `${url.protocol}//${url.host}`,
			projectId,
		};
	} catch {
		return null;
	}
};

export const isLocalDsnPublicKey = (publicKey: string): boolean =>
	publicKey === 'rdn_local' || publicKey.endsWith('_local');
