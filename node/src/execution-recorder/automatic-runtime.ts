/**
 * Compiler-instrumented functions and the initialized SDK can live in separate bundles. This
 * versioned global registry joins them without generated code importing a physical SDK file. Source
 * identity is encoded once per module as a compact plan table so call sites pass only a numeric index.
 */
import type { RasputinExecution } from './execution-recorder-types';
import type { EncodedFunctionPlan } from './function-plan';

export const AUTOMATIC_RUNTIME_SYMBOL = 'rasputin.execution.runtime.v2';

const runtimeSymbol = Symbol.for(AUTOMATIC_RUNTIME_SYMBOL);

type ModuleRunner = <T>(planIndex: number, args: ArrayLike<unknown>, callback: () => T) => T;

type DispatchCell = {
	run: ModuleRunner;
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

const passthrough: ModuleRunner = (_planIndex, _args, callback) => callback();

const bindPassthrough = (module: RegisteredModule) => {
	module.cell.run = passthrough;
};

const isRegistry = (value: object): value is AutomaticRuntimeRegistry =>
	Array.isArray(Reflect.get(value, 'runtimes')) &&
	Array.isArray(Reflect.get(value, 'modules')) &&
	typeof Reflect.get(value, 'register') === 'function';

const registerModule = (
	registry: AutomaticRuntimeRegistry,
	plans: readonly EncodedFunctionPlan[],
): ModuleRunner => {
	const cell: DispatchCell = { run: passthrough };
	const module: RegisteredModule = { plans, cell };
	registry.modules.push(module);
	registry.runtimes.at(-1)?.bind(module);
	return (planIndex, args, callback) => cell.run(planIndex, args, callback);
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
	if (existing && typeof existing === 'object' && isRegistry(existing)) return existing;

	const registry = createRegistry();
	Reflect.set(globalThis, runtimeSymbol, registry);
	return registry;
};

export const resetAutomaticExecutionRuntime = (): void => {
	Reflect.deleteProperty(globalThis, runtimeSymbol);
};

/** Connect transformed application functions to this SDK instance. */
export const installAutomaticExecutionRuntime = (execution: RasputinExecution): (() => void) => {
	const registry = getAutomaticRuntimeRegistry();
	const runtime: AutomaticRuntime = {
		bind(module) {
			const prepared = execution.prepareFunctionPlans(module.plans);
			module.cell.run = (planIndex, args, callback) => {
				const plan = prepared[planIndex];
				return plan ? execution.runPreparedFunction(plan, args, callback) : callback();
			};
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
