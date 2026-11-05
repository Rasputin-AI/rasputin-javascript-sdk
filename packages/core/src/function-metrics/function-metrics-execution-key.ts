import { FUNCTION_METRICS_MAX_EXECUTION_KEY_LENGTH } from './function-metrics-limits';

const NAMED_EXECUTION_KINDS = new Set(['job', 'scheduled', 'custom', 'serverless']);

/**
 * Matches `buildExecutionKey` / `parseExecutionKey` and the Node recorder key.
 * The stored key is already canonical: uppercase HTTP method, no query string.
 */
export const isCanonicalFunctionMetricsExecutionKey = (key: string): boolean => {
	if (key.length === 0 || key.length > FUNCTION_METRICS_MAX_EXECUTION_KEY_LENGTH) return false;

	if (key.startsWith('http:')) {
		const rest = key.slice('http:'.length);
		const colon = rest.indexOf(':');
		if (colon <= 0 || colon === rest.length - 1) return false;

		const method = rest.slice(0, colon);
		const route = rest.slice(colon + 1);
		if (!method || method.trim().toUpperCase() !== method) return false;
		if (!route || route.trim() !== route || route.includes('?') || route.includes('://')) {
			return false;
		}

		return true;
	}

	const colon = key.indexOf(':');
	if (colon <= 0 || colon === key.length - 1) return false;

	const kind = key.slice(0, colon);
	const name = key.slice(colon + 1);
	if (!NAMED_EXECUTION_KINDS.has(kind) || !name || name.trim() !== name) return false;

	return true;
};
