import { Elysia } from 'elysia';
import { RasputinInit } from '../../src/rasputin-init';

const enabled = process.env.RASPUTIN_HTTP_BENCHMARK_RECORDER === 'enabled';
const port = Number(process.env.RASPUTIN_HTTP_BENCHMARK_PORT ?? 3900);

let cpuStartedAt = process.cpuUsage();
let memoryStartedAt = process.memoryUsage();
let peakRss = memoryStartedAt.rss;
let peakHeap = memoryStartedAt.heapUsed;

const transport = async (_input: string | URL | Request, init?: RequestInit) => {
	void init;
	return new Response(null, { status: 202 });
};

const { client, plugin: rasputinPlugin } = RasputinInit(
	{
		projectApiKey: 'test-key',
		environment: 'benchmark',
		release: 'abcdef0',
		apiUrl: 'http://127.0.0.1:1',
		repoRoot: import.meta.dir,
		executionRecorder: { enabled },
	},
	{
		fetch: transport,
		announceDeploy: false,
		installTransportSignalHandlers: false,
		installGlobalHandlers: false,
	},
);

const readWallet = async (id: number) => {
	await Promise.resolve();
	return { id, balance: id * 100, metadata: { currency: 'EUR' } };
};

const normalizeWallet = (wallet: Awaited<ReturnType<typeof readWallet>>) => ({
	...wallet,
	balance: wallet.balance / 100,
});

const handleBenchmarkRequest = async (iteration: number, fail: boolean) => {
	const wallet = normalizeWallet(await readWallet(iteration));
	if (fail) throw new Error(`HTTP benchmark failure ${iteration}`);
	return wallet;
};

const memorySampler = setInterval(() => {
	const current = process.memoryUsage();
	peakRss = Math.max(peakRss, current.rss);
	peakHeap = Math.max(peakHeap, current.heapUsed);
}, 10);

const app = new Elysia()
	.use(rasputinPlugin)
	.get('/status', () => 'ok')
	.get('/benchmark', ({ query }) =>
		handleBenchmarkRequest(Number(query.iteration ?? 0), query.fail === '1'),
	)
	.post('/__benchmark/reset', async () => {
		await client.flush();
		cpuStartedAt = process.cpuUsage();
		memoryStartedAt = process.memoryUsage();
		peakRss = memoryStartedAt.rss;
		peakHeap = memoryStartedAt.heapUsed;
		return { ok: true };
	})
	.get('/__benchmark/stats', async () => {
		await client.flush();
		const cpu = process.cpuUsage(cpuStartedAt);
		const current = process.memoryUsage();
		return {
			cpuUserUs: cpu.user,
			cpuSystemUs: cpu.system,
			peakRss,
			peakHeap,
			heapDelta: current.heapUsed - memoryStartedAt.heapUsed,
			recorder: client.execution.getStats(),
		};
	})
	.listen(port);

console.log(`READY ${app.server?.port}`);

const shutdown = async () => {
	clearInterval(memorySampler);
	await client.close();
	app.stop();
};

process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
