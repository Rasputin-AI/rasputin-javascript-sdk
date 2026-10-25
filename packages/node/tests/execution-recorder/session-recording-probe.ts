import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { runScoped } from '../run-scoped';

const uploads: Array<{ outcome: string; args: unknown }> = [];
const execution = createExecutionRecorder(
	{ enabled: true, adaptive: { enabled: true } },
	{
		nowMs: () => 1_000,
		sessionCaptureSnapshot: () => new Map([['job:probe', { sessionId: 's1', expiresAtMs: 2_000 }]]),
		consumeSession: () => ({
			sessionId: 's1',
			expiresAtMs: 2_000,
		}),
		onSessionRecording: (payload) => {
			const enter = payload.runtimeState.events.find((event) => event.type === 'function_enter');
			uploads.push({
				outcome: payload.outcome,
				args: enter && enter.type === 'function_enter' ? enter.args : undefined,
			});
		},
	},
);
const work = execution.trace('src/jobs.ts:work', (id: string) => id);
runScoped(execution, { kind: 'job', name: 'probe' }, () => work('usr_1'));
process.stdout.write(
	`RASPUTIN_SESSION${JSON.stringify({
		uploaded: uploads.length === 1,
		outcome: uploads[0]?.outcome,
		args: uploads[0]?.args,
	})}`,
);
