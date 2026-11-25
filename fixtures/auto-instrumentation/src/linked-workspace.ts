import { RasputinInit } from '@rasputin-ai/elysia';
import { Elysia } from 'elysia';

const loadLinkedValue = (id: string) => ({ id, amount: 126 });

const failLinkedRequest = async (id: string) => {
	const value = loadLinkedValue(id);
	await Promise.resolve();
	throw new Error(`AUTO_LINKED_WORKSPACE_PROBE:${value.amount}`);
};

const { client, plugin } = RasputinInit({
	dsn: 'http://rdn_local@localhost/local',
	projectApiKey: 'rp_test',
	environment: 'local',
	release: 'aaaaaaaa',
	apiUrl: process.env.RASPUTIN_API_URL,
	repoRoot: process.env.FIXTURE_REPO_ROOT,
	moduleUrl: import.meta.url,
	enabled: true,
	executionRecorder: { alwaysCaptureValues: true },
});

const app = new Elysia()
	.use(plugin)
	.get('/linked/:id', ({ params }) => failLinkedRequest(params.id));

// This line is deliberately after SDK initialization and application construction. If linked SDK
// source instruments itself, recursive recorder entry prevents the process from reaching it.
console.log('RASPUTIN_LINKED_WORKSPACE_STARTUP_COMPLETE');

const response = await app.handle(new Request('http://localhost/linked/value-1'));
if (response.status !== 500) throw new Error(`Unexpected Elysia status: ${response.status}`);

await client.flush(5_000);
process.exit(0);
