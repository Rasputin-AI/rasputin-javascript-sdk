import adapter from '@sveltejs/adapter-node';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	kit: {
		adapter: adapter({
			out: 'build',
			precompress: false,
		}),
		csrf: {
			trustedOrigins: ['http://127.0.0.1:4179'],
		},
	},
};

export default config;
