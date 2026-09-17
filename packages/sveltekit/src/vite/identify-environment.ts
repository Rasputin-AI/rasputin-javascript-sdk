export type ViteBuildTarget = 'client' | 'ssr';

export type IdentifiedBuildTarget = ViteBuildTarget | 'unknown';

export const identifyBuildTarget = (input: {
	environmentName?: string;
	ssr?: boolean;
	configSsr?: boolean;
}): IdentifiedBuildTarget => {
	const name = input.environmentName?.trim();
	if (name === 'client') return 'client';
	if (name === 'ssr') return 'ssr';
	if (name) return 'unknown';
	if (input.ssr === true) return 'ssr';
	if (input.ssr === false) return 'client';
	if (input.configSsr === true) return 'ssr';
	if (input.configSsr === false) return 'client';
	return 'unknown';
};
