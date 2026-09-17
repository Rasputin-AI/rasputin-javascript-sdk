import { json } from '@sveltejs/kit';
import { echoBody } from '$lib/server/helpers';

export const prerender = false;

export const GET = ({ url }) => json({ body: echoBody(url.searchParams.get('id') ?? 'none') });
