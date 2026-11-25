import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';

const scenario = process.argv[2] ?? '';
const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
const scope = execution.createScope({ kind: 'custom' });

if (scenario === 'forget') {
	process.prependListener('unhandledRejection', (reason) => {
		if (reason instanceof Error && reason.message === 'forget') {
			process.stdout.write('unhandled');
			process.exit(0);
		}
	});
	scope.run(async () => {
		throw new Error('forget');
	});
	scope.finish();
	setTimeout(() => process.exit(2), 2000).unref?.();
}

if (scenario === 'same-tick') {
	process.prependListener('unhandledRejection', () => {
		process.stdout.write('unhandled');
	});
	const returned = scope.run(async () => {
		throw new Error('same-tick');
	});
	returned.catch(() => {
		process.stdout.write('caught');
	});
	scope.finish();
	setTimeout(() => process.exit(0), 50).unref?.();
}

if (scenario === 'late') {
	let unhandled = false;
	process.prependListener('unhandledRejection', (reason, promise) => {
		if (reason instanceof Error && reason.message === 'handled-later') {
			unhandled = true;
			queueMicrotask(() => {
				promise.catch(() => {});
			});
		}
	});
	process.prependListener('rejectionHandled', () => {
		if (unhandled) {
			process.stdout.write('handled');
			process.exit(0);
		}
	});
	scope.run(async () => {
		throw new Error('handled-later');
	});
	scope.finish();
	setTimeout(() => process.exit(2), 2000).unref?.();
}
