/**
 * The parts of the Rollup, Rolldown, Vite, tsdown and esbuild plugin interfaces these plugins use.
 * Declaring them here means none of those packages has to be installed for the types to resolve.
 */

export type RasputinBundlerOptions = {
	enabled?: boolean;
	release: string;
	/** Secret project API key used to upload the instrumentation manifest. */
	projectApiKey?: string;
	apiUrl?: string;
};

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
		// `module` is an `object` because every bundler declares a type of its own for it.
		handler(code: string, id: string, module?: object): { code: string; map?: never } | undefined;
	};
	outputOptions?(this: unknown, options: OutputSettings): OutputSettings;
	generateBundle?(options: OutputSettings, bundle: Record<string, BundleFile>): void;
	writeBundle?(): Promise<void>;
};

export type EsbuildSettings = {
	platform?: 'browser' | 'node' | 'neutral';
	sourcemap?: boolean | 'linked' | 'external' | 'inline' | 'both';
	sourcesContent?: boolean;
	keepNames?: boolean;
	metafile?: boolean;
	loader?: Record<string, string>;
	absWorkingDir?: string;
};

export type EsbuildOutputFile = {
	path: string;
	text: string;
	contents: Uint8Array;
};

export type EsbuildResult = {
	errors: unknown[];
	/** Only there when esbuild leaves writing the files to its caller, as tsup does. */
	outputFiles?: EsbuildOutputFile[];
	metafile?: { outputs: Record<string, unknown> };
};

export type EsbuildBuild = {
	initialOptions: EsbuildSettings;
	onStart(callback: () => void): void;
	onLoad(
		options: { filter: RegExp; namespace: string },
		callback: (module: {
			path: string;
			/** Import attributes, such as `with { type: 'text' }`. */
			with?: { type?: string };
		}) => Promise<{ contents: string; loader?: never } | undefined>,
	): void;
	onEnd(callback: (result: EsbuildResult) => Promise<void>): void;
};

export type RasputinEsbuildPlugin = {
	name: string;
	setup(build: EsbuildBuild): void;
};
