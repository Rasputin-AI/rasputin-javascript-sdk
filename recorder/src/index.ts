export type { CallHandle } from './call-handle';
export { isolateHandle, passthroughHandle } from './call-handle';
export type { CaptureClass } from './capture-class';
export { CAPTURE_CLASS_CODE, captureClassFromCode } from './capture-class';
export type { EncodedFunctionPlan } from './encoded-function-plan';
export {
	compactRuntimeFunctionId,
	encodedPlanIsReactiveSparse,
	encodedPlanOmitsCallValues,
	encodedPlanSkipsEvents,
	withOmittedCallValues,
	withPreBodyParameterEvaluation,
} from './encoded-function-plan';
export type { AutomaticFunctionSource } from './function-plan';
export { definitionFromEncodedPlan, encodeFunctionPlan } from './function-plan';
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
export { runExactlyOnce } from './run-exactly-once';
export { AUTOMATIC_RUNTIME_SYMBOL } from './runtime-symbol';
