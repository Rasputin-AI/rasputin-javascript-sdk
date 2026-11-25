import { transformSource } from '@rasputin-ai/instrumentation';
import { passthroughHandle } from '@rasputin-ai/recorder';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { ExecutionJournal } from '../../src/execution-recorder/execution-journal';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';

const transformed = transformSource(
	`
function child(id) { return id; }
function boom() { throw new Error('probe-boom'); }
function parent() {
  const values = [];
  for (let id = 1; id <= 5; id++) values.push(child(id));
  boom();
  return values;
}
function once() { return 11; }
`,
	{ filePath: 'packages/node/tests/execution-recorder/fixtures/call-setup-probe.js' },
);
if (!transformed) throw new Error('transform failed');

resetAutomaticExecutionRuntime();
const api = new Function(`${transformed.code}; return { child, boom, parent, once };`)() as {
	child: (id: number) => number;
	boom: () => never;
	parent: () => number[];
	once: () => number;
};
const execution = createExecutionRecorder({
	enabled: true,
	alwaysCaptureValues: true,
	maxCapturedCallsPerFunction: 3,
});
const uninstall = installAutomaticExecutionRuntime(execution);
const originalStart = ExecutionJournal.prototype.startCall;
let parentError: unknown;
try {
	const scope = execution.createScope({ kind: 'job', name: 'probe' });
	try {
		scope.run(api.parent);
	} catch (error) {
		parentError = error;
		scope.observeError(error);
	}
	scope.finish();
	const state = execution.getErrorState(
		scope.observeError(parentError instanceof Error ? parentError : new Error('missing')),
	);
	ExecutionJournal.prototype.startCall = () => {
		throw new Error('journal-start');
	};
	const startCallResult = execution.createScope({ kind: 'custom' }).run(() => api.once());
	ExecutionJournal.prototype.startCall = originalStart;
	const shared = passthroughHandle();
	process.stdout.write(
		'RASPUTIN_CALL_SETUP' +
			JSON.stringify({
				parentMessage: parentError instanceof Error ? parentError.message : '',
				startCallResult,
				captured: execution.getStats().functionCallsCaptured,
				suppressed: execution.getStats().repeatedCallsSuppressed,
				observed: execution.getStats().functionCallsObserved,
				eventTypes: state?.events.map((event) => event.type) ?? [],
				passthroughSame: passthroughHandle() === shared,
				leave: shared.leave(4),
			}),
	);
} finally {
	ExecutionJournal.prototype.startCall = originalStart;
	uninstall();
	resetAutomaticExecutionRuntime();
}
