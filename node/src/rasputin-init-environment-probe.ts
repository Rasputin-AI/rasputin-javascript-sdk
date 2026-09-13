import { RasputinInit } from './rasputin-init';

const scenario = process.env.RASPUTIN_ENV_SCENARIO ?? 'valid';
const apiUrl = process.env.RASPUTIN_ENV_API_URL ?? 'http://127.0.0.1:1';

const options = {
	dsn: 'http://rdn_test@localhost/proj_test',
	projectApiKey: 'rp_test',
	release: 'abcdef0',
	environment: 'production',
	apiUrl,
	logSuccess: false,
	installGlobalHandlers: true,
	installTransportSignalHandlers: false,
};

if (scenario === 'undefined') Object.assign(options, { environment: undefined });
if (scenario === 'null') Object.assign(options, { environment: null });
if (scenario === 'empty') options.environment = '';
if (scenario === 'whitespace') options.environment = '   ';
if (scenario === 'node-env') {
	const nodeEnvKey = 'NODE_ENV';
	Object.assign(options, { environment: process.env[nodeEnvKey] });
}

RasputinInit(options);

setTimeout(() => {
	process.stdout.write('survived');
}, 400);
