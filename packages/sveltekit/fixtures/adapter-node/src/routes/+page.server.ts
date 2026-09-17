import { pageLabel } from '$lib/server/helpers';
import { privateFixtureSecret } from '$lib/server/secrets';

export const prerender = false;

export const load = () => ({
	page: pageLabel(),
	secretLength: privateFixtureSecret().length,
});
