import { browser } from '$app/environment';

export const prerender = false;

export const load = () => {
	if (browser) throw new Error('client-load-boom');
	return {};
};
