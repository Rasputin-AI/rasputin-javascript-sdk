import { describe, expect, test } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';
import { rememberRequestScope, requestScopeFor } from '../src/server/request-scopes';
import { type ServerRuntimeScope, unusedErrorObservation } from '../src/shared/server-runtime';

const fakeScope = (): ServerRuntimeScope => ({
	run: (callback) => callback(),
	observeError: () => unusedErrorObservation(),
	finish: () => {},
});

const eventFor = (request: Request, route: string): RequestEvent =>
	({
		request,
		route: { id: route },
	}) as RequestEvent;

describe('SvelteKit request scope association', () => {
	test('an exact RequestEvent match wins', () => {
		const request = new Request('http://localhost/same');
		const eventA = eventFor(request, '/a');
		const eventB = eventFor(request, '/b');
		const scopeA = fakeScope();
		const scopeB = fakeScope();
		rememberRequestScope(eventA, scopeA);
		rememberRequestScope(eventB, scopeB);
		expect(requestScopeFor(eventA)).toBe(scopeA);
		expect(requestScopeFor(eventB)).toBe(scopeB);
	});

	test('a unique Request identity is used when the event object is cloned', () => {
		const request = new Request('http://localhost/unique');
		const event = eventFor(request, '/unique');
		const scope = fakeScope();
		rememberRequestScope(event, scope);
		expect(requestScopeFor({ ...event, tracing: { enabled: false } } as RequestEvent)).toBe(scope);
	});

	test('a Request used by two scopes is never guessed', () => {
		const request = new Request('http://localhost/shared');
		const eventA = eventFor(request, '/a');
		const eventB = eventFor(request, '/b');
		const scopeA = fakeScope();
		const scopeB = fakeScope();
		rememberRequestScope(eventA, scopeA);
		rememberRequestScope(eventB, scopeB);
		expect(requestScopeFor({ ...eventA } as RequestEvent)).toBeUndefined();
		expect(requestScopeFor({ ...eventB } as RequestEvent)).toBeUndefined();
		expect(requestScopeFor(eventA)).toBe(scopeA);
	});

	test('dropping the first scope handle cannot make an ambiguous Request unique again', () => {
		const request = new Request('http://localhost/sticky');
		let scopeA: ServerRuntimeScope | undefined = fakeScope();
		const scopeB = fakeScope();
		rememberRequestScope(eventFor(request, '/a'), scopeA);
		rememberRequestScope(eventFor(request, '/b'), scopeB);
		scopeA = undefined;
		expect(requestScopeFor({ request, route: { id: '/later' } } as RequestEvent)).toBeUndefined();
	});

	test('remembering the same scope twice keeps the Request unique', () => {
		const request = new Request('http://localhost/once');
		const event = eventFor(request, '/once');
		const scope = fakeScope();
		rememberRequestScope(event, scope);
		rememberRequestScope(eventFor(request, '/once-again'), scope);
		expect(requestScopeFor({ ...event } as RequestEvent)).toBe(scope);
	});

	test('a missing event and request fail closed', () => {
		expect(
			requestScopeFor({
				request: new Request('http://localhost/missing'),
				route: { id: '/missing' },
			} as RequestEvent),
		).toBeUndefined();
	});
});
