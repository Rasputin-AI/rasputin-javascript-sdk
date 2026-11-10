import type { ExecutionMetadata } from './execution-recorder-types';

export const MAX_EXECUTION_TYPE_KEY_LENGTH = 256;

const NAMED_KINDS = new Set(['job', 'scheduled', 'custom', 'serverless']);

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const boundedKey = (key: string): string | undefined => {
	return key.length > 0 && key.length <= MAX_EXECUTION_TYPE_KEY_LENGTH ? key : undefined;
};

/**
 * Stable type identity for adaptive recording. Incomplete metadata returns
 * undefined instead of a coarse fallback.
 */
export const executionTypeKey = (metadata: ExecutionMetadata): string | undefined => {
	if (metadata.kind === 'http') {
		const method = trimmed(metadata.request?.method).toUpperCase();
		const route = trimmed(metadata.request?.route);
		if (!method || !route) return undefined;
		if (route.includes('?') || route.includes('://')) return undefined;
		return boundedKey(`http:${method}:${route}`);
	}

	if (!NAMED_KINDS.has(metadata.kind)) return undefined;

	const name = trimmed(metadata.name);
	if (!name) return undefined;

	return boundedKey(`${metadata.kind}:${name}`);
};

export const isHttpClientErrorStatus = (status: unknown): boolean => {
	return typeof status === 'number' && Number.isFinite(status) && status >= 400 && status < 500;
};

export const isHttpServerErrorStatus = (status: unknown): boolean => {
	return typeof status === 'number' && Number.isFinite(status) && status >= 500;
};

export const executionOutcomeFailed = (input: {
	hasError: boolean;
	runFailed: boolean;
	status?: number | null;
}): boolean => input.hasError || input.runFailed || isHttpServerErrorStatus(input.status);
