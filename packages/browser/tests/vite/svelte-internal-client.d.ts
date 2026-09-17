declare module 'svelte/internal/client' {
	export function effect_root(fn: () => void): () => void;
	export function derived(fn: () => unknown): unknown;
	export function user_effect(fn: () => unknown): void;
	export function user_pre_effect(fn: () => void): void;
	export function state(value: unknown): unknown;
	export function get(value: unknown): unknown;
	export function set(store: unknown, value: unknown): void;
	export function flush(): void;
}
