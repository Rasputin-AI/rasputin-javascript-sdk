import { rasputinClientHooks } from '@rasputin-ai/sveltekit/client';

const rasputin = rasputinClientHooks({
	environment: 'fixture',
	release: 'abcdef0',
	dsn: 'http://rdn_public@localhost/proj_fixture',
	enabled: true,
	logSuccess: false,
	init: async () => {
		globalThis.__rasputinClientInit = (globalThis.__rasputinClientInit ?? 0) + 1;
	},
	handleError: ({ message }) => ({ message: `user:${message}` }),
});

export const init = rasputin.init;
export const handleError = rasputin.handleError;
