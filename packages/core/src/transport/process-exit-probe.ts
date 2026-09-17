import type { IngestEvent } from '../create-ingest-event/create-ingest-event-types';
import { createTransport } from './create-transport';

const scenario = process.env.RASPUTIN_EXIT_SCENARIO ?? 'exit-after-code';
const ingestUrl = process.env.RASPUTIN_EXIT_INGEST_URL ?? 'http://127.0.0.1:1/ingest';

const event: IngestEvent = {
	type: 'Error',
	message: 'probe',
	stack_frames: [{ filename: 'probe.ts', lineno: 1, colno: 1, in_app: true }],
	occurred_at: '2026-09-09T00:00:00.000Z',
	environment: 'audit',
	origin: 'server',
	resolution: 'none',
	release: 'probe',
};

const transport = createTransport({
	ingestUrl,
	projectApiKey: 'audit-key',
	installSignalHandlers: true,
	flushIntervalMs: 60_000,
	maxRetries: 0,
	enabled: true,
});

transport.enqueue(event);

if (scenario === 'exit-after-code') {
	process.emit('SIGTERM');
	process.exit(0);
	console.log('this should never execute');
}

if (scenario === 'sigterm-sole') {
	process.emit('SIGTERM');
}
