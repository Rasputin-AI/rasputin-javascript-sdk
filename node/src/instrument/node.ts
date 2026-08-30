/** Register Rasputin's application-source transformer before Node loads the application entry point. */
import { registerRasputinNodeHooks } from '../auto-instrumentation/node-hooks';
import { sdkPackageScopeRootFrom } from '../auto-instrumentation/sdk-source-boundary';

registerRasputinNodeHooks({
	excludedRoots: [sdkPackageScopeRootFrom(import.meta.url)],
});
