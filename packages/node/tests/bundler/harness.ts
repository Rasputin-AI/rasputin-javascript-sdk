/**
 * Runs a build of the fixture app with the real SDK and prints what it would send to Rasputin. It is
 * compiled to plain JavaScript first, so that it runs on both Node and Bun.
 */
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { createIngestEvent } from '@rasputin-ai/core';
import { RasputinInit } from '../../src/rasputin-init';

type IngestEvent = ReturnType<typeof createIngestEvent>;

const sentEvents: IngestEvent[] = [];

const decodeBody = (body: RequestInit['body']): string => {
	if (typeof body === 'string') return body;

	const bytes = Buffer.from(body as Uint8Array);
	if (bytes[0] === 0x1f && bytes[1] === 0x8b) return gunzipSync(bytes).toString('utf8');

	return bytes.toString('utf8');
};

const captureFetch = async (_input: unknown, init?: RequestInit) => {
	if (init?.body) {
		const { events } = JSON.parse(decodeBody(init.body)) as { events?: IngestEvent[] };
		sentEvents.push(...(events ?? []));
	}

	return Response.json({ ok: true });
};

const rasputin = RasputinInit(
	{
		dsn: 'http://rdn_test@localhost/proj_test',
		projectApiKey: 'rp_test',
		environment: 'production',
		release: 'abcdef0',
		apiUrl: 'http://127.0.0.1:1',
		repoRoot: process.cwd(),
		logSuccess: false,
		installGlobalHandlers: false,
		installTransportSignalHandlers: false,
		executionRecorder: { alwaysCaptureValues: true },
	},
	{ fetch: captureFetch },
);

/**
 * Error frame columns are left out: run unbundled, a caller's column points into the instrumented
 * code, so the bundled builds are checked against the source instead.
 */
const frameOf = ({ function: name, source }: IngestEvent['stack_frames'][number]) => {
	const { column, ...position } = source ?? {};

	return { function: name, source: position, column };
};

/** Everything that should be the same however the app was built. Ids and timings are left out. */
const reportOf = (event: IngestEvent) => {
	const functions = new Map(
		event.runtime_state?.functions.map((definition) => [definition.functionId, definition]),
	);

	const frames = event.stack_frames
		.filter((frame) => frame.in_app && !frame.filename.includes('harness'))
		.map(frameOf);

	const calls = event.runtime_state?.events.flatMap((call) => {
		if (call.type !== 'function_enter') return [];

		const definition = functions.get(call.functionId);
		return [
			{
				function: definition?.name,
				source: definition?.source,
				params: definition?.params,
				args: call.args,
			},
		];
	});

	return { message: event.message, frames, calls };
};

const entry = pathToFileURL(process.argv[2] ?? '').href;
const { scenarios } = (await import(entry)) as { scenarios: Record<string, () => unknown> };

for (const [name, run] of Object.entries(scenarios)) {
	const scope = rasputin.execution.createScope({ kind: 'custom', name });

	await scope.run(async () => {
		try {
			await run();
		} catch (error) {
			rasputin.captureException(error, { observation: scope.observeError(error) });
		}
	});
	scope.finish();
}

await rasputin.flush();
await rasputin.close();
console.log(`REPORT ${JSON.stringify(sentEvents.map(reportOf))}`);
