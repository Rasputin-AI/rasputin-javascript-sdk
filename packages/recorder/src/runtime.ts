/**
 * Browser-safe recorder entry.
 *
 * Omits Node source locators so Vite does not pull `@rasputin-ai/core` file
 * path helpers into the client bundle.
 */
export type { CallHandle } from './call-handle';
export { isolateHandle, passthroughHandle } from './call-handle';
export type { EncodedFunctionPlan } from './encoded-function-plan';
export { compactRuntimeFunctionId } from './encoded-function-plan';
export type {
	AutomaticRuntime,
	AutomaticRuntimeRegistry,
	DispatchCell,
	ModuleRunner,
	RegisteredModule,
} from './registry';
export {
	attachRunner,
	bindPassthrough,
	createRegistry,
	getAutomaticRuntimeRegistry,
	isCompatibleRegistry,
	isolateEnter,
	resetAutomaticExecutionRuntime,
} from './registry';
export { AUTOMATIC_RUNTIME_SYMBOL } from './runtime-symbol';
