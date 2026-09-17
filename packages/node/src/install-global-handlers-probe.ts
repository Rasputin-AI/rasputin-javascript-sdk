import { installGlobalHandlers } from './install-global-handlers';

const kind = process.argv[2] ?? 'plain';
const mode = process.argv[3] ?? 'unhandled';

if (kind === 'rasputin') {
	installGlobalHandlers(
		{
			captureException: () => {},
			flush: async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
			},
		},
		{ flushTimeoutMs: 200 },
	);
}

if (mode === 'ue-recover' || mode === 'both' || mode === 'late-handled-ue') {
	process.on('uncaughtException', () => {
		process.stdout.write('ue-recovered');
	});
}

if (mode === 'ur-existing' || mode === 'both') {
	process.on('unhandledRejection', () => {
		process.stdout.write('ur-handled');
	});
}

if (mode === 'uncaught') {
	setTimeout(() => {
		throw new Error('probe-uncaught');
	}, 0);
} else if (mode === 'late-handled' || mode === 'late-handled-ue') {
	const pending = Promise.reject(new Error('probe-late'));
	setImmediate(() => {
		pending.catch(() => {
			process.stdout.write('late-caught');
		});
	});
	await new Promise((resolve) => setTimeout(resolve, 80));
	process.stdout.write('continued');
	process.exit(0);
} else {
	Promise.reject(new Error('probe-unhandled'));
	if (mode !== 'unhandled-empty') {
		await new Promise((resolve) => setTimeout(resolve, 80));
		process.stdout.write('continued');
		process.exit(0);
	}
}
