import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

const execution = createExecutionRecorder({ enabled: true, adaptive: { enabled: true } });
const boom = execution.trace('src/jobs.ts:boom', (id: string) => {
	throw new Error(id);
});
let thrown: unknown;
try {
	runScoped(execution, { kind: 'job', name: 'probe' }, () => boom('usr_1'));
} catch (error) {
	thrown = error;
}
const state = errorState(execution, thrown);
const enter = state?.events.find((event) => event.type === 'function_enter');
process.stdout.write(
	`RASPUTIN_ADAPTIVE${JSON.stringify({
		argsOmitted: enter && enter.type === 'function_enter' ? enter.argsOmitted : undefined,
		hasArgs: enter && enter.type === 'function_enter' ? 'args' in enter : false,
		functionValues: state?.captureProfile.functionValues,
		serializedValues: execution.getStats().serializedValues,
	})}`,
);
