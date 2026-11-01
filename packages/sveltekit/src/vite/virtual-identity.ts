import type { RasputinEnvironment } from '@rasputin-ai/core';

export const VIRTUAL_IDENTITY_ID = 'virtual:rasputin-identity';
export const RESOLVED_VIRTUAL_IDENTITY_ID = `\0${VIRTUAL_IDENTITY_ID}`;
export const BUILD_IDENTITIES_MARKER = '@@RASPUTIN_IDENTITIES@@';
export const BUILD_STATS_MARKER = '@@RASPUTIN_STATS@@';

export const isVirtualIdentityId = (id: string): boolean =>
	id === VIRTUAL_IDENTITY_ID || id === RESOLVED_VIRTUAL_IDENTITY_ID;

export const clientIdentitySource = (input: {
	buildId: string;
	release: string;
	environment?: RasputinEnvironment;
}): string => {
	const lines = [
		`globalThis.__RASPUTIN_BUILD_ID__ = ${JSON.stringify(input.buildId)};`,
		`globalThis.__RASPUTIN_RELEASE__ = ${JSON.stringify(input.release)};`,
		`globalThis.__RASPUTIN_BUILD_IDENTITIES__ = globalThis.__RASPUTIN_BUILD_IDENTITIES__ ?? "${BUILD_IDENTITIES_MARKER}";`,
		`globalThis.__RASPUTIN_BUILD_STATS__ = globalThis.__RASPUTIN_BUILD_STATS__ ?? "${BUILD_STATS_MARKER}";`,
	];

	if (input.environment) {
		lines.splice(
			2,
			0,
			`globalThis.__RASPUTIN_ENVIRONMENT__ = ${JSON.stringify(input.environment)};`,
		);
	}

	return `${lines.join('\n')}\n`;
};
