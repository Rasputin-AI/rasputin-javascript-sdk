/**
 * Versioned automatic-runtime registry (v3).
 *
 * Compatible runtime binds; missing runtime stays passthrough; an incompatible
 * object at the global symbol is not replaced. Instrumented modules do not
 * require init-before-import.
 */
import { type CallHandle, isolateHandle, passthroughHandle } from './call-handle';
import type { EncodedFunctionPlan } from './encoded-function-plan';
import { AUTOMATIC_RUNTIME_SYMBOL } from './runtime-symbol';

const runtimeSymbol = Symbol.for(AUTOMATIC_RUNTIME_SYMBOL);

type ModuleRun = <T>(
	planIndex: number,
	args: ArrayLike<unknown>,
	callback: () => T,
	omitValues?: boolean,
) => T;

export type ModuleRunner = ModuleRun & {
	enter: (
		planIndex: number,
		args: ArrayLike<unknown>,
		omitValues?: boolean,
		callee?: object,
	) => CallHandle;
};

export type DispatchCell = {
	run: ModuleRun;
	enter: ModuleRunner['enter'];
};

export type RegisteredModule = {
	plans: readonly EncodedFunctionPlan[];
	cell: DispatchCell;
	moduleIndex?: number;
};

export type AutomaticRuntime = {
	bind: (module: RegisteredModule) => void;
};

export type AutomaticRuntimeRegistry = {
	runtimes: AutomaticRuntime[];
	modules: RegisteredModule[];
	register: (plans: readonly EncodedFunctionPlan[], moduleIndex?: number) => ModuleRunner;
};

const passthroughRun: ModuleRun = (_planIndex, _args, callback) => callback();
const passthroughEnter: ModuleRunner['enter'] = () => passthroughHandle();

export const bindPassthrough = (module: RegisteredModule) => {
	module.cell.run = passthroughRun;
	module.cell.enter = passthroughEnter;
};

export const attachRunner = (cell: DispatchCell): ModuleRunner => {
	const run = ((planIndex, args, callback, omitValues) =>
		cell.run(planIndex, args, callback, omitValues)) as ModuleRunner;
	run.enter = (planIndex, args, omitValues, callee) =>
		cell.enter(planIndex, args, omitValues, callee);
	return run;
};

export const isCompatibleRegistry = (value: object): value is AutomaticRuntimeRegistry =>
	typeof Reflect.get(value, 'register') === 'function' &&
	Array.isArray(Reflect.get(value, 'runtimes')) &&
	Array.isArray(Reflect.get(value, 'modules'));

const registerModule = (
	registry: AutomaticRuntimeRegistry,
	plans: readonly EncodedFunctionPlan[],
	moduleIndex?: number,
): ModuleRunner => {
	const cell: DispatchCell = { run: passthroughRun, enter: passthroughEnter };
	const module: RegisteredModule = {
		plans,
		cell,
		...(moduleIndex === undefined ? {} : { moduleIndex }),
	};
	registry.modules.push(module);
	registry.runtimes.at(-1)?.bind(module);
	return attachRunner(cell);
};

export const createRegistry = (): AutomaticRuntimeRegistry => {
	const registry: AutomaticRuntimeRegistry = {
		runtimes: [],
		modules: [],
		register(plans, moduleIndex) {
			return registerModule(registry, plans, moduleIndex);
		},
	};
	return registry;
};

export const getAutomaticRuntimeRegistry = (): AutomaticRuntimeRegistry => {
	const existing = Reflect.get(globalThis, runtimeSymbol);
	if (existing && typeof existing === 'object' && isCompatibleRegistry(existing)) {
		return existing;
	}
	if (existing != null) {
		return createRegistry();
	}
	const registry = createRegistry();
	Reflect.set(globalThis, runtimeSymbol, registry);
	return registry;
};

export const resetAutomaticExecutionRuntime = (): void => {
	Reflect.deleteProperty(globalThis, runtimeSymbol);
};

export const isolateEnter = (enter: ModuleRunner['enter']): ModuleRunner['enter'] => {
	return (planIndex, args, omitValues, callee) => {
		try {
			return isolateHandle(enter(planIndex, args, omitValues, callee));
		} catch {
			return passthroughHandle();
		}
	};
};
