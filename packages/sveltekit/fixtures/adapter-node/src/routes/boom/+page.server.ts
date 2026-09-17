export const prerender = false;

export const load = ({ url }) => {
	throw new Error(`boom:${url.searchParams.get('id') ?? 'none'}`);
};
