/**
 * Loads Svelte's compiler from the Rasputin web app without a workspace dependency.
 * Types are local because that package's published typings do not match these tests.
 */
type Compiled = { js: { code: string; map?: object } };
type CompileOptions = {
	filename?: string;
	css?: 'injected' | 'external';
	generate?: 'client' | 'server';
};

type SvelteCompiler = {
	compile: (source: string, options?: CompileOptions) => Compiled;
	compileModule: (source: string, options?: CompileOptions) => Compiled;
};

const compilerUrl = new URL(
	'../../../../rasputin/apps/web/node_modules/svelte/compiler',
	import.meta.url,
);
const compiler = (await import(compilerUrl.href)) as SvelteCompiler;
export const compile = compiler.compile;
export const compileModule = compiler.compileModule;
