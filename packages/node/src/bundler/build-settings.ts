/**
 * Bundling must not change what Rasputin reports: stack traces need source maps to point at the
 * original files, and function names need to survive so that errors keep grouping together. Both are
 * only turned on when the build has not said either way.
 */
import type { EsbuildSettings, OutputSettings, TsdownSettings, ViteSettings } from './plugin-types';

const SOURCE_MAP_NOTICE =
	'[rasputin] source maps enabled for readable stack traces. Set sourcemap: false to turn them off.';

const SOURCE_MAPS_OFF_NOTICE =
	'[rasputin] source maps are off, so stack traces will point at the bundle. Set sourcemap: true to turn them on.';

const runsOnRolldown = (context: unknown): boolean => {
	const { meta } = (context ?? {}) as { meta?: { rolldownVersion?: string } };

	return Boolean(meta?.rolldownVersion);
};

export const createBuildSettings = () => {
	let turnedSourceMapsOn = false;

	const turnSourceMapsOn = () => {
		if (!turnedSourceMapsOn) console.log(SOURCE_MAP_NOTICE);
		turnedSourceMapsOn = true;
	};

	const vite = (context: unknown, config: ViteSettings): ViteSettings => {
		const settings: ViteSettings = {};

		if (config.build?.sourcemap === undefined) {
			turnSourceMapsOn();
			settings.build = { sourcemap: true };
		}

		const minifiesWithEsbuild = !runsOnRolldown(context);
		const choseNames = config.esbuild === false || config.esbuild?.minifyIdentifiers !== undefined;

		if (minifiesWithEsbuild && !choseNames) {
			settings.esbuild = { minifyIdentifiers: false };
		}

		return settings;
	};

	const tsdown = (config: TsdownSettings): TsdownSettings | undefined => {
		if (config.sourcemap !== undefined) return undefined;

		turnSourceMapsOn();
		return { sourcemap: true };
	};

	const output = (context: unknown, options: OutputSettings): OutputSettings => {
		const settings = { ...options };

		if (settings.sourcemap === undefined) {
			turnSourceMapsOn();
			settings.sourcemap = true;
		}

		// Maps we turned on only need positions, not a copy of the source code.
		if (turnedSourceMapsOn) settings.sourcemapExcludeSources ??= true;

		if (runsOnRolldown(context)) settings.keepNames ??= true;

		return settings;
	};

	// esbuild has no hook for changing options, so they are changed in place before it starts.
	const esbuild = (options: EsbuildSettings) => {
		options.keepNames ??= true;
		// Lists the files esbuild writes itself, whose source maps still have to be annotated.
		options.metafile = true;

		// tsup passes `false` when its own `sourcemap` is unset, so it cannot be turned on for it.
		if (options.sourcemap === false) console.warn(SOURCE_MAPS_OFF_NOTICE);

		if (options.sourcemap === undefined) {
			turnSourceMapsOn();
			options.sourcemap = true;
			options.sourcesContent ??= false;
		}
	};

	return { vite, tsdown, output, esbuild };
};
