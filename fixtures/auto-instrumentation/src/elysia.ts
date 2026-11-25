import { RasputinInit } from '@rasputin-ai/elysia';
import { Elysia } from 'elysia';

const loadWallet = (id: string) => ({ id, balance: 84 });

const failWallet = async (id: string) => {
	const wallet = loadWallet(id);
	await Promise.resolve();
	throw new Error(`AUTO_ELYSIA_PROBE:${wallet.balance}`);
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

const app = new Elysia().use(plugin).get('/wallets/:id', ({ params }) => failWallet(params.id));

const response = await app.handle(new Request('http://localhost/wallets/wallet-1'));
if (response.status !== 500) throw new Error(`Unexpected Elysia status: ${response.status}`);

await client.flush(5_000);
process.exit(0);
