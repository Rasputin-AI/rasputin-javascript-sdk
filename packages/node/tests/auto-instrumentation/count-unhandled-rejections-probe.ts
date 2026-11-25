import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { installAutomaticExecutionRuntime } from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/index';
import { runScoped } from '../run-scoped';

const source = `
const failLater = () => Promise.reject(new Error('fire-and-forget failure'));
function fireAndForget() { void failLater(); return 'done'; }
`;

const count = async (trigger: () => unknown) => {
	let seen = 0;
	const handler = () => {
		seen += 1;
	};
	const on = process.on.bind(process) as (event: string, listener: () => void) => void;
	const off = process.off.bind(process) as (event: string, listener: () => void) => void;
	on('unhandledRejection', handler);
	try {
		trigger();
		await new Promise((resolve) => setTimeout(resolve, 40));
	} finally {
		off('unhandledRejection', handler);
	}
	return seen;
};

const transformed = transformSource(source, {
	filePath: resolve('packages/node/tests/auto-instrumentation/fixtures/unhandled.ts'),
});
if (!transformed) throw new Error('transform returned undefined');
const plain = new Function(`${source}; return fireAndForget;`)() as () => string;
const instrumented = new Function(`${transformed.code}; return fireAndForget;`)() as () => string;
const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
const uninstall = installAutomaticExecutionRuntime(execution);
const plainCount = await count(() => plain());
const instrumentedCount = await count(() =>
	runScoped(execution, { kind: 'custom' }, () => instrumented()),
);
uninstall();
process.stdout.write(JSON.stringify({ plain: plainCount, instrumented: instrumentedCount }));
