import { RasputinInit } from '@rasputin-ai/node';
import { throwProbe } from './thrower.js';

const client = RasputinInit({
	projectApiKey: 'fixture-key',
	environment: 'fixture',
	release: 'aaaaaaaa',
	apiUrl: process.env.RASPUTIN_API_URL,
	repoRoot: process.env.FIXTURE_REPO_ROOT,
	moduleUrl: import.meta.url,
	enabled: true,
});

const loadFixtureValue = client.execution.trace(
	'src/manual-recorder.ts:loadFixtureValue',
	(id: string) => ({ id, ready: true }),
);

const failFixture = client.execution.trace('src/manual-recorder.ts:failFixture', (id: string) => {
	loadFixtureValue(id);
	throwProbe();
});

let runtimeState: ReturnType<typeof client.execution.getErrorState>;
try {
	client.execution.run({ kind: 'custom', name: 'manual-recorder-fixture' }, () =>
		failFixture('fixture-value'),
	);
} catch (error) {
	runtimeState = client.execution.getErrorState(error);
}

try {
	throwProbe();
} catch (error) {
	client.captureException(error, { runtimeState });
}

await client.flush();
process.exit(0);
