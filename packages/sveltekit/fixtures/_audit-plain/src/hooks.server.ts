export const init = async () => {
	globalThis.__rasputinFixtureInit = (globalThis.__rasputinFixtureInit ?? 0) + 1;
};
export const handle = async ({ event, resolve }) => {
	event.locals.seen = 'user-handle';
	return resolve(event);
};
export const handleError = ({ error, status }) => ({
	message: error instanceof Error ? error.message : 'server-error',
	status,
});
