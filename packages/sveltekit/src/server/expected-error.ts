import { isActionFailure, isHttpError, isRedirect } from '@sveltejs/kit';

/** SvelteKit expected failures are not unexpected exceptions. */
export const isExpectedFrameworkError = (error: unknown): boolean => {
	try {
		return isHttpError(error) || isRedirect(error) || isActionFailure(error);
	} catch {
		return false;
	}
};
