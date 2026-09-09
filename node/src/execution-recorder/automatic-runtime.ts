/**
 * Compiler-instrumented functions and the initialized SDK can live in separate bundles. This
 * versioned global registry joins them without generated code importing a physical SDK file. Source
 * identity is encoded once per module as a compact plan table so call sites pass only a numeric index.
 */
import type { ExecutionRuntime } from './execution-recorder-types';
import type { EncodedFunctionPlan } from './function-plan';
import { runExactlyOnce } from './run-exactly-once';

export const AUTOMATIC_RUNTIME_SYMBOL = 'rasputin.execution.runtime.v3';

const runtimeSymbol = Symbol.for(AUTOMATIC_RUNTIME_SYMBOL);

type CallHandle = {
	leave: (value?: unknown) => unknown;
	fail: (error: unknown, liveArgs?: ArrayLike<unknown>) => void;
	end: () => void;
	run: <T>(callback: () => T) => T;
	suspend: (value?: unknown) => unknown;
	resume: (value?: unknown) => unknown;
};

const passthroughHandle = (): CallHandle => ({
	leave: (value) => value,
	fail: () => {},
	end: () => {},
	run: function __rasputinHandleRun__(callback) {
		return runExactlyOnce((invoke) => invoke(), callback);
	},
	suspend: (value) => value,
	resume: (value) => value,
});

const isolateHandle = (handle: CallHandle): CallHandle => ({
	leave: (value) => {
		try {
			return handle.leave(value);
		} catch {
			return value;
		}
	},
	fail: (error, liveArgs) => {
		try {
			handle.fail(error, liveArgs);
		} catch {
			// Recorder failures must not replace the application's error.
		}
	},
	end: () => {
		try {
			handle.end();
		} catch {
			// Recorder failures must not replace the application's result.
		}
	},
	run: function __rasputinHandleRun__(callback) {
		return runExactlyOnce((invoke) => handle.run(invoke), callback);
	},
	suspend: (value) => {
		try {
			return handle.suspend(value);
		} catch {
			return value;
		}
	},
	resume: (value) => {
		try {
			return handle.resume(value);
		} catch {
			return value;
		}
	},
});

type ModuleRun = <T>(
	planIndex: number,
	args: ArrayLike<unknown>,
	callback: () => T,
	omitValues?: boolean,
) => T;

type ModuleRunner = ModuleRun & {
	enter: (planIndex: number, args: ArrayLike<unknown>, omitValues?: boolean) => CallHandle;
};

type DispatchCell = {
	run: ModuleRun;
	enter: ModuleRunner['enter'];
};

type RegisteredModule = {
	plans: readonly EncodedFunctionPlan[];
	cell: DispatchCell;
};

type AutomaticRuntime = {
	bind: (module: RegisteredModule) => void;
};

type AutomaticRuntimeRegistry = {
	runtimes: AutomaticRuntime[];
	modules: RegisteredModule[];
	register: (plans: readonly EncodedFunctionPlan[]) => ModuleRunner;
};

const passthroughRun: ModuleRun = (_planIndex, _args, callback) => callback();
const passthroughEnter: ModuleRunner['enter'] = () => passthroughHandle();

const bindPassthrough = (module: RegisteredModule) => {
	module.cell.run = passthroughRun;
	module.cell.enter = passthroughEnter;
};

const attachRunner = (cell: DispatchCell): ModuleRunner => {
	const run = ((planIndex, args, callback, omitValues) =>
		cell.run(planIndex, args, callback, omitValues)) as ModuleRunner;
	run.enter = (planIndex, args, omitValues) => cell.enter(planIndex, args, omitValues);
	return run;
};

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
				plan
					? execution.enterPreparedFunction(plan, args, omitValues)
					: passthroughEnter(planIndex, args, omitValues),
			);
		} catch {
			return passthroughHandle();
		}
	};
};

const isRegistry = (value: object): value is AutomaticRuntimeRegistry =>
	Array.isArray(Reflect.get(value, 'runtimes')) &&
	Array.isArray(Reflect.get(value, 'modules')) &&
	typeof Reflect.get(value, 'register') === 'function';

const registerModule = (
	registry: AutomaticRuntimeRegistry,
	plans: readonly EncodedFunctionPlan[],
): ModuleRunner => {
	const cell: DispatchCell = { run: passthroughRun, enter: passthroughEnter };
	const module: RegisteredModule = { plans, cell };
	registry.modules.push(module);
	registry.runtimes.at(-1)?.bind(module);
	return attachRunner(cell);
};

const createRegistry = (): AutomaticRuntimeRegistry => {
	const registry: AutomaticRuntimeRegistry = {
		runtimes: [],
		modules: [],
		register(plans) {
			return registerModule(registry, plans);
		},
	};
	return registry;
};

export const getAutomaticRuntimeRegistry = (): AutomaticRuntimeRegistry => {
	const existing = Reflect.get(globalThis, runtimeSymbol);
	if (existing && typeof existing === 'object' && isRegistry(existing)) {
		return existing;
	}

	const registry = createRegistry();
	Reflect.set(globalThis, runtimeSymbol, registry);
	return registry;
};

export const resetAutomaticExecutionRuntime = (): void => {
	Reflect.deleteProperty(globalThis, runtimeSymbol);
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
