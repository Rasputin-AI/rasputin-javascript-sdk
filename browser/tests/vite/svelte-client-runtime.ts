/**
 * Loads Svelte's client runtime from the Rasputin web app so reactive-sparse
 * tests can execute compiled `$.derived` / `$.user_effect` without a workspace Svelte dep.
 */
export type SvelteClientRuntime = {
	effect_root: (fn: () => void) => () => void;
	derived: (fn: () => unknown) => unknown;
	user_effect: (fn: () => unknown) => void;
	user_pre_effect: (fn: () => void) => void;
	state: (value: unknown) => unknown;
	get: (value: unknown) => unknown;
	set: (store: unknown, value: unknown) => void;
	flush: () => void;
};

const clientUrl = new URL(
	'../../../../rasputin/apps/web/node_modules/svelte/src/internal/client/index.js',
	import.meta.url,
);
export const svelteClient = (await import(clientUrl.href)) as SvelteClientRuntime;
