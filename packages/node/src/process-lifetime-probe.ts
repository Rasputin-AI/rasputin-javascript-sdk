import { RasputinInit } from './rasputin-init';

const scenario = process.env.RASPUTIN_LIFETIME_SCENARIO ?? 'deploy';
const apiUrl = process.env.RASPUTIN_LIFETIME_API_URL ?? 'http://127.0.0.1:1';

const options = {
	dsn: 'http://rdn_test@localhost/proj_test',
	projectApiKey: 'rp_test',
	release: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
	environment: 'local',
	enabled: true,
	apiUrl,
	logSuccess: false,
} as const;

const client = RasputinInit(options);
if (scenario === 'uncaught-twice') RasputinInit(options);

if (scenario === 'queued' || scenario === 'sigterm' || scenario === 'sigint') {
	client.captureException(new Error('once'));
}
if (scenario === 'uncaught' || scenario === 'uncaught-twice') {
	setTimeout(() => {
		throw new Error('uncaught-boom');
	}, 5);
}
if (scenario === 'sigterm') process.emit('SIGTERM');
if (scenario === 'sigint') process.emit('SIGINT');
