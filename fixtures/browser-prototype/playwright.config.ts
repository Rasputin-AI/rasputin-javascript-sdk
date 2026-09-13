import { execFileSync } from 'node:child_process';
import { defineConfig, devices } from '@playwright/test';

const root = import.meta.dirname;

const takeFreePorts = (): [number, number] => {
	const output = execFileSync(
		process.execPath,
		[
			'-e',
			"require('net').createServer().listen(0,'127.0.0.1',function(){const a=this;require('net').createServer().listen(0,'127.0.0.1',function(){const ports=a.address().port+' '+this.address().port;a.close(()=>this.close(()=>process.stdout.write(ports)))})})",
		],
		{ encoding: 'utf8' },
	).trim();
	const [first, second] = output.split(' ').map(Number);
	if (!Number.isInteger(first) || !Number.isInteger(second) || first <= 0 || second <= 0) {
		throw new Error(`failed to allocate isolated preview ports: ${output}`);
	}
	if (first === second) {
		throw new Error('isolated preview ports must differ');
	}
	return [first, second];
};

const readPort = (name: string): number | undefined => {
	const raw = process.env[name];
	if (raw === undefined || raw === '') return undefined;
	const port = Number(raw);
	if (!Number.isInteger(port) || port <= 0) {
		throw new Error(`${name} must be a free TCP port, got ${raw}`);
	}
	return port;
};

const allocated = takeFreePorts();
const instrumentedPort = readPort('RASPUTIN_FIXTURE_PORT') ?? allocated[0];
const plainPort = readPort('RASPUTIN_FIXTURE_PLAIN_PORT') ?? allocated[1];
if (instrumentedPort === plainPort) {
	throw new Error('instrumented and plain preview ports must differ');
}
process.env.RASPUTIN_FIXTURE_PORT = String(instrumentedPort);
process.env.RASPUTIN_FIXTURE_PLAIN_PORT = String(plainPort);

export default defineConfig({
	testDir: './tests-browser',
	fullyParallel: false,
	workers: 1,
	timeout: 60_000,
	expect: { timeout: 15_000 },
	reporter: [['list']],
	use: {
		trace: 'off',
		baseURL: `http://127.0.0.1:${instrumentedPort}`,
	},
	webServer: [
		{
			command: `bun --bun ./node_modules/vite/bin/vite.js preview --outDir dist --host 127.0.0.1 --port ${instrumentedPort} --strictPort`,
			port: instrumentedPort,
			reuseExistingServer: false,
			cwd: root,
		},
		{
			command: `bun --bun ./node_modules/vite/bin/vite.js preview --outDir dist-plain --host 127.0.0.1 --port ${plainPort} --strictPort`,
			port: plainPort,
			reuseExistingServer: false,
			cwd: root,
		},
	],
	projects: [
		{ name: 'chromium', use: { ...devices['Desktop Chrome'] } },
		{ name: 'firefox', use: { ...devices['Desktop Firefox'] } },
		{ name: 'webkit', use: { ...devices['Desktop Safari'] } },
	],
});
