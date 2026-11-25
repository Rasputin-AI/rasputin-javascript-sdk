import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

// The parent sets the diagnostic flag before this process imports the recorder.
const nested = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
const getUser = nested.trace('src/users.ts:getUser', async (id: string) => {
	await Promise.resolve();
	return { id, currency: 'EUR' };
});
const checkout = nested.trace('src/checkout.ts:checkout', async (id: string) => {
	await getUser(id);
	throw new Error('checkout failed');
});
let thrown: unknown;
try {
	await runScoped(nested, { kind: 'job', name: 'checkout' }, () => checkout('usr_8421'));
} catch (error) {
	thrown = error;
}
const state = errorState(nested, thrown);

const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
const traced = execution.trace('src/stats.ts:work', async (delayMs: number) => {
	if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
	if (delayMs < 0) throw new Error('failed');
});
const fail = execution.trace('src/stats.ts:fail', () => {
	throw new Error('failed');
});
await runScoped(execution, { kind: 'job', name: 'success' }, () => traced(0));
try {
	runScoped(execution, { kind: 'job', name: 'failure' }, () => fail());
} catch {
	// The escaped application error is expected.
}
const beforeConcurrent = execution.getStats();
await Promise.all([
	runScoped(execution, { kind: 'job', name: 'concurrent-a' }, () => traced(5)),
	runScoped(execution, { kind: 'job', name: 'concurrent-b' }, () => traced(1)),
]);
const afterConcurrent = execution.getStats();

const outside = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
const outsideResult = outside.runFunction('src/math.ts:add', [1, 2], () => 3);
process.stdout.write(
	JSON.stringify({
		nestedExecution: state?.execution,
		nestedInlineWallTimeMs: state?.recorder?.inlineWallTimeMs,
		beforeConcurrent,
		afterConcurrent,
		outsideResult,
		outsideStats: outside.getStats(),
	}),
);
