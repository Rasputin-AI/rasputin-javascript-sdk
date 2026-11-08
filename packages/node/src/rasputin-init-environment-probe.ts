import { RasputinInit, type RasputinNodeOptions } from './rasputin-init';

const scenario = process.env.RASPUTIN_ENV_SCENARIO ?? 'valid';
const apiUrl = process.env.RASPUTIN_ENV_API_URL ?? 'http://127.0.0.1:1';

const shared = {
	dsn: 'http://rdn_test@localhost/proj_test',
	projectApiKey: 'rp_test',
	release: 'abcdef0',
	apiUrl,
	logSuccess: false,
	installGlobalHandlers: true,
	installTransportSignalHandlers: false,
} satisfies Omit<RasputinNodeOptions, 'environment'>;

if (scenario === 'valid') {
	RasputinInit({ ...shared, environment: 'production' });
} else {
	let environment: RasputinNodeOptions['environment'] | string | null | undefined = 'production';
	if (scenario === 'undefined') environment = undefined;
	if (scenario === 'null') environment = null;
	if (scenario === 'empty') environment = '';
	if (scenario === 'whitespace') environment = '   ';
	if (scenario === 'node-env') {
		const nodeEnvKey = 'NODE_ENV';
		environment = process.env[nodeEnvKey];
	}
	// @ts-expect-error probe supplies invalid environment values to assert init stays fail-safe
	RasputinInit({ ...shared, environment });
}

setTimeout(() => {
	process.stdout.write('survived');
}, 400);
