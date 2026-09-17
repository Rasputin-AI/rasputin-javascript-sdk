import { rasputinServerHooks } from '@rasputin-ai/sveltekit';
import { node } from '@rasputin-ai/sveltekit/runtime/node';
import { building } from '$app/environment';

const rasputin = rasputinServerHooks({
	server: node({
		dsn: process.env.RASPUTIN_DSN ?? '',
		projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY ?? '',
		environment: 'fixture',
		release: 'abcdef0',
		apiUrl: process.env.RASPUTIN_API_URL,
		logSuccess: false,
		installGlobalHandlers: false,
		installTransportSignalHandlers: false,
	}),
	building,
	init: async () => {
		globalThis.__rasputinFixtureInit = (globalThis.__rasputinFixtureInit ?? 0) + 1;
	},
	handle: async ({ event, resolve }) => {
		event.locals.seen = 'user-handle';
		return resolve(event);
	},
	handleError: ({ error, status }) => ({
		message: error instanceof Error ? error.message : 'server-error',
		status,
	}),
});

export const init = rasputin.init;
export const handle = rasputin.handle;
export const handleError = rasputin.handleError;
