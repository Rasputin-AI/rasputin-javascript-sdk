/**
 * Compiler-instrumented functions and the initialized SDK can live in separate bundles. This
 * versioned global registry joins them without generated code importing a physical SDK file. Source
 * identity is encoded once per module as a compact plan table so call sites pass only a numeric index.
 */
import {
	AUTOMATIC_RUNTIME_SYMBOL,
	type AutomaticRuntime,
	bindPassthrough,
	getAutomaticRuntimeRegistry,
	isolateHandle,
	passthroughHandle,
	type RegisteredModule,
	resetAutomaticExecutionRuntime,
} from '@rasputin-ai/recorder';
import type { ExecutionRuntime } from './execution-recorder-types';

export { AUTOMATIC_RUNTIME_SYMBOL, getAutomaticRuntimeRegistry, resetAutomaticExecutionRuntime };

const bindExecution = (execution: ExecutionRuntime, module: RegisteredModule) => {
	const prepared = execution.prepareFunctionPlans(module.plans);
	module.cell.run = (planIndex, args, callback, omitValues) => {
		const plan = prepared[planIndex];
		return plan ? execution.runPreparedFunction(plan, args, callback, omitValues) : callback();
	};
	module.cell.enter = (planIndex, args, omitValues) => {
		try {
			const plan = prepared[planIndex];
			return isolateHandle(
				plan ? execution.enterPreparedFunction(plan, args, omitValues) : passthroughHandle(),
			);
		} catch {
			return passthroughHandle();
		}
	};
};

/** Connect transformed application functions to this SDK instance. */
export const installAutomaticExecutionRuntime = (execution: ExecutionRuntime): (() => void) => {
	const registry = getAutomaticRuntimeRegistry();
	const runtime: AutomaticRuntime = {
		bind(module) {
			bindExecution(execution, module);
		},
	};
	registry.runtimes.push(runtime);
	for (const module of registry.modules) runtime.bind(module);
	return () => {
		const index = registry.runtimes.lastIndexOf(runtime);
		if (index >= 0) registry.runtimes.splice(index, 1);
		const current = registry.runtimes.at(-1);
		for (const module of registry.modules) {
			if (current) current.bind(module);
			else bindPassthrough(module);
		}
	};
};
