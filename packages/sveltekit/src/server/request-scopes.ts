import type { RequestEvent } from '@sveltejs/kit';
import type { ServerRuntimeScope } from '../shared/server-runtime';

type RequestBinding =
	| { readonly status: 'unique'; readonly scope: ServerRuntimeScope }
	| { readonly status: 'ambiguous' };

const eventScopes = new WeakMap<RequestEvent, ServerRuntimeScope>();
const requestBindings = new WeakMap<Request, RequestBinding>();

export const rememberRequestScope = (event: RequestEvent, scope: ServerRuntimeScope): void => {
	eventScopes.set(event, scope);
	const request = event.request;
	const existing = requestBindings.get(request);
	if (existing === undefined) {
		requestBindings.set(request, { status: 'unique', scope });
		return;
	}
	if (existing.status === 'ambiguous') {
		return;
	}
	if (existing.scope !== scope) {
		requestBindings.set(request, { status: 'ambiguous' });
	}
};

export const requestScopeFor = (event: RequestEvent): ServerRuntimeScope | undefined => {
	const exact = eventScopes.get(event);
	if (exact !== undefined) {
		return exact;
	}
	const binding = requestBindings.get(event.request);
	if (binding?.status === 'unique') {
		return binding.scope;
	}
	return undefined;
};
