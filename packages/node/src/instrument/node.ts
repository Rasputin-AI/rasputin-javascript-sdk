/** Register Rasputin's application-source transformer before Node loads the application entry point. */
import { registerRasputinNodeHooks } from '../auto-instrumentation/node-hooks';
import { sdkPackageScopeRootFrom } from '../auto-instrumentation/sdk-source-boundary';
import { warnIfProductionRuntimeTransform } from '../auto-instrumentation/warn-production-runtime-transform';

warnIfProductionRuntimeTransform();
registerRasputinNodeHooks({
	excludedRoots: [sdkPackageScopeRootFrom(import.meta.url)],
});
