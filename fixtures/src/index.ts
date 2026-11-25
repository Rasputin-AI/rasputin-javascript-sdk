import { RasputinInit } from '@rasputin-ai/node';
import { throwProbe } from './thrower.js';

const client = RasputinInit({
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

const loadFixtureValue = client.execution.trace(
	'src/manual-recorder.ts:loadFixtureValue',
	(id: string) => ({ id, ready: true }),
);

const failFixture = client.execution.trace('src/manual-recorder.ts:failFixture', (id: string) => {
	loadFixtureValue(id);
	throwProbe();
});

function runManualRecorderFixture() {
	failFixture('fixture-value');
}

const scope = client.execution.createScope({ kind: 'custom', name: 'manual-recorder-fixture' });
try {
	scope.run(runManualRecorderFixture);
} catch (error) {
	const observation = scope.observeError(error);
	client.captureException(error, { observation });
} finally {
	scope.finish();
}

await client.flush();
process.exit(0);
