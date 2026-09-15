/**
 * Types are local because Svelte's published typings do not match these tests.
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

const compiler = (await import('svelte/compiler')) as SvelteCompiler;
export const compile = compiler.compile;
export const compileModule = compiler.compileModule;
