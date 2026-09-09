/**
 * Load-time transformation pulls the TypeScript compiler into the application process. Production
 * should prefer `rasputin-instrument` at build time; this warning exists so that fallback stays
 * available without being mistaken for the low-overhead path.
 */
export const RUNTIME_TRANSFORM_WARNING_SUPPRESS_ENV = 'RASPUTIN_SUPPRESS_RUNTIME_TRANSFORM_WARNING';

const warnedSymbol = Symbol.for('rasputin.runtimeTransformWarning');

export const warnIfProductionRuntimeTransform = (): void => {
	if (process.env.NODE_ENV !== 'production') return;
	if (process.env[RUNTIME_TRANSFORM_WARNING_SUPPRESS_ENV] === '1') return;
	if (Reflect.get(globalThis, warnedSymbol)) return;
	Reflect.set(globalThis, warnedSymbol, true);
	console.warn(
		'[rasputin] This production process is wrapping source as it loads (`--import` / `--preload`). Instrument compiled output at build time with `rasputin-instrument` instead — wrapping at startup is slower and uses more memory. Set RASPUTIN_SUPPRESS_RUNTIME_TRANSFORM_WARNING=1 to hide this warning.',
	);
};
