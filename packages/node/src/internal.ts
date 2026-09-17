export { scheduleInstrumentationManifestUpload } from './auto-instrumentation/schedule-instrumentation-manifest-upload';
export type {
	ExecutionRuntime,
	ExecutionRuntimeScope,
	ExecutionState,
	PreparedCallHandle,
} from './execution-recorder';
export { createExecutionRecorder } from './execution-recorder';
export { installAutomaticExecutionRuntime } from './execution-recorder/automatic-runtime';
export { inertErrorObservation } from './execution-recorder/error-observation';
export type { InstallGlobalHandlersOptions } from './install-global-handlers';
export { installGlobalHandlers } from './install-global-handlers';
