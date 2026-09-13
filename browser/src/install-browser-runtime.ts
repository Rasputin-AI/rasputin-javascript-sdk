/**
 * Binds the shared registry to the browser recorder enter function.
 *
 * Module evaluation stays passthrough until this runs. It does not own
 * observe or reactive globals.
 */
import {
	type CallHandle,
	type EncodedFunctionPlan,
	getAutomaticRuntimeRegistry,
	passthroughHandle,
} from '@rasputin-ai/recorder/runtime';

type BrowserEnter = (
	moduleIndex: number,
	planIndex: number,
	args?: ArrayLike<unknown>,
	omitValues?: boolean,
	plan?: EncodedFunctionPlan,
	callee?: object,
) => CallHandle;

export const installBrowserExecutionRuntime = (enter: BrowserEnter): (() => void) => {
	const registry = getAutomaticRuntimeRegistry();
	const runtime = {
		bind(module: {
			moduleIndex?: number;
			plans: readonly EncodedFunctionPlan[];
			cell: {
				enter: (
					planIndex: number,
					args: ArrayLike<unknown>,
					omitValues?: boolean,
					callee?: object,
				) => CallHandle;
				run: (
					planIndex: number,
					args: ArrayLike<unknown>,
					callback: () => unknown,
					omitValues?: boolean,
				) => unknown;
			};
		}) {
			module.cell.enter = (planIndex, args, omitValues, callee) => {
				return enter(
					module.moduleIndex ?? 0,
					planIndex,
					args,
					omitValues,
					module.plans[planIndex],
					callee,
				);
			};
			module.cell.run = (planIndex, args, callback, omitValues) => {
				const handle = module.cell.enter(planIndex, args, omitValues);
				try {
					const result = handle.run(callback);
					handle.leave(result);
					return result;
				} catch (error) {
					handle.fail(error, args);
					throw error;
				} finally {
					handle.end();
				}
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
			else {
				module.cell.enter = () => passthroughHandle();
				module.cell.run = (_planIndex, _args, callback) => callback();
			}
		}
	};
};
