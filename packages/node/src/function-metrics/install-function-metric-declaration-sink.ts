import { registerFunctionMetricDeclarations } from './function-metric-declaration-registry';

const REGISTER = '__rasputinRegisterFunctionMetricDeclarations';
const PENDING = '__rasputinPendingFunctionMetricDeclarations';

export const installFunctionMetricDeclarationSink = (): void => {
	Reflect.set(globalThis, REGISTER, registerFunctionMetricDeclarations);

	const pending = Reflect.get(globalThis, PENDING);
	if (!Array.isArray(pending) || pending.length === 0) return;
	registerFunctionMetricDeclarations(pending);
	pending.length = 0;
};
