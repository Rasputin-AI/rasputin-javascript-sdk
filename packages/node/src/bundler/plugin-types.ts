/**
 * The parts of the Rollup, Rolldown, Vite and tsdown plugin interfaces this plugin uses. Declaring
 * them here means none of those packages has to be installed for the types to resolve.
 */

export type OutputSettings = {
	dir?: string;
	file?: string;
	sourcemap?: boolean | 'inline' | 'hidden';
	sourcemapExcludeSources?: boolean;
	/** Rolldown only: keeps function and class names through renaming and minification. */
	keepNames?: boolean;
};

export type ViteSettings = {
	build?: { ssr?: boolean | string; sourcemap?: boolean | 'inline' | 'hidden' };
	/** Vite 7 and older minify with esbuild. */
	esbuild?: false | { minifyIdentifiers?: boolean };
};

export type TsdownSettings = {
	sourcemap?: boolean | 'inline' | 'hidden';
};

export type BundleFile = {
	type: 'asset' | 'chunk';
	source?: string | Uint8Array;
};

export type RasputinBundlerPlugin = {
	name: string;
	enforce?: 'pre';
	apply?: 'build';
	applyToEnvironment?(environment: { name: string }): boolean;
	// `this` is `unknown` because every bundler declares a context type of its own.
	config?(this: unknown, config: ViteSettings): ViteSettings | undefined;
	tsdownConfig?(config: TsdownSettings): TsdownSettings | undefined;
	buildStart?(options: object): void;
	transform?: {
		order: 'pre';
		handler(code: string, id: string): { code: string; map?: never } | undefined;
	};
	outputOptions?(this: unknown, options: OutputSettings): OutputSettings;
	generateBundle?(options: OutputSettings, bundle: Record<string, BundleFile>): void;
	writeBundle?(): Promise<void>;
};
