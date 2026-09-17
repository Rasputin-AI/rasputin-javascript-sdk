import type { ServerRuntimeScope } from '../shared/server-runtime';

const scopes = new WeakMap<object, ServerRuntimeScope>();

export const rememberRequestScope = (event: object, scope: ServerRuntimeScope) => {
	scopes.set(event, scope);
};

export const requestScopeFor = (event: object): ServerRuntimeScope | undefined => scopes.get(event);
