export const isSvelteCompiledPath = (idOrPath: string): boolean => {
	const path = idOrPath.split('?')[0]?.replaceAll('\\', '/') ?? '';
	return path.endsWith('.svelte') || path.endsWith('.svelte.ts') || path.endsWith('.svelte.js');
};
