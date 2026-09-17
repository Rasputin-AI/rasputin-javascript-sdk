import { decorate } from '$lib/server/helpers';

export const prerender = false;

export const actions = {
	default: async ({ request }) => {
		const data = await request.formData();
		return { saved: decorate(String(data.get('name') ?? '')) };
	},
};
