export type IdentifiedBuildTarget = 'ssr' | 'unknown';

export const identifyBuildTarget = (input: {
	environmentName?: string;
	ssr?: boolean;
	configSsr?: boolean;
}): IdentifiedBuildTarget => {
	const name = input.environmentName?.trim();
	if (name === 'ssr') return 'ssr';
	if (name) return 'unknown';
	if (input.ssr === true || input.configSsr === true) return 'ssr';
	return 'unknown';
};
