import { isRecord } from '../generic/is-record';
import { defaultIngestFetch } from '../transport/node-http-fetch';
import type { TransportFetch } from '../transport/transport-types';

type VersionTriple = readonly [number, number, number];

type SdkUpdateCheckOptions = {
	packageName: string;
	currentVersion: string;
	fetch?: TransportFetch;
};

const VERSION_CHECK_TIMEOUT_MS = 2_000;
const STRICT_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

let scheduled = false;

const flagOn = (value: string | undefined): boolean => value === '1' || value === 'true';

const parseVersion = (value: string): VersionTriple | null => {
	const match = STRICT_VERSION.exec(value.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
};

const isNewer = (latest: VersionTriple, current: VersionTriple): boolean =>
	latest[0] !== current[0]
		? latest[0] > current[0]
		: latest[1] !== current[1]
			? latest[1] > current[1]
			: latest[2] > current[2];

// bun test sets NODE_ENV=test; CI and the opt-out skip npm so tests and airgapped
// hosts never depend on the registry.
const shouldSkipSdkUpdateCheck = (): boolean => {
	try {
		if (process.env.NODE_ENV === 'test') return true;
		if (flagOn(process.env.CI)) return true;
		if (flagOn(process.env.RASPUTIN_DISABLE_SDK_UPDATE_CHECK)) return true;
		return false;
	} catch {
		return true;
	}
};

const checkSdkUpdate = async (options: SdkUpdateCheckOptions): Promise<void> => {
	try {
		const packageName = options.packageName.trim();
		const current = parseVersion(options.currentVersion);
		if (!packageName || !current) return;

		const fetchFn = options.fetch ?? defaultIngestFetch();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), VERSION_CHECK_TIMEOUT_MS);
		timer.unref?.();

		try {
			const response = await fetchFn(
				`https://registry.npmjs.org/${packageName.replace('/', '%2F')}/latest`,
				{
					method: 'GET',
					headers: { Accept: 'application/json' },
					signal: controller.signal,
				},
			);
			if (!response.ok) return;
			const body: unknown = await response.json();
			if (!isRecord(body) || typeof body.version !== 'string') return;
			const latest = parseVersion(body.version);
			if (!latest || !isNewer(latest, current)) return;
			console.info(
				`[rasputin] Upgrade available! Your ${packageName} version (${options.currentVersion.trim()}) is behind. Latest version: ${body.version.trim()}.`,
			);
		} finally {
			clearTimeout(timer);
		}
	} catch {
		// SDK must never throw into the host app
	}
};

export const scheduleSdkUpdateCheck = (options: SdkUpdateCheckOptions): void => {
	try {
		if (scheduled || shouldSkipSdkUpdateCheck()) return;
		scheduled = true;
		void checkSdkUpdate(options);
	} catch {
		return;
	}
};
