import { RasputinInit } from '@rasputin-ai/node';

const loadUser = (id: string) => ({ id, plan: 'pro' });

const calculateTotal = (user: { id: string; plan: string }, quantity: number) => ({
	owner: user.id,
	total: quantity * 21,
});

const checkout = async () => {
	const user = loadUser('user-1');
	const order = calculateTotal(user, 2);
	await Promise.resolve();
	throw new Error(`AUTO_GENERIC_PROBE:${order.total}`);
};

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

const scope = client.execution.createScope({ kind: 'job', name: 'automatic-checkout' });
try {
	await scope.run(checkout);
} catch (error) {
	const observation = scope.observeError(error);
	client.captureException(error, { observation });
} finally {
	scope.finish();
}

await client.flush(5_000);
process.exit(0);
