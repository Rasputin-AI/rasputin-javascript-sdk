/** Register Rasputin's application-source transformer before Bun loads the application entry point. */
import { plugin } from 'bun';
import { createRasputinBunPlugin } from '../auto-instrumentation/bun-plugin';
import { sdkPackageScopeRootFrom } from '../auto-instrumentation/sdk-source-boundary';
import { warnIfProductionRuntimeTransform } from '../auto-instrumentation/warn-production-runtime-transform';

warnIfProductionRuntimeTransform();
plugin(
	createRasputinBunPlugin({
		excludedRoots: [sdkPackageScopeRootFrom(import.meta.url)],
	}),
);
