import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { rasputin } from '../../browser/src/vite/plugin.ts';

const mockCheckoutApi = (): Plugin => {
	const handle = (
		req: { url?: string; method?: string },
		res: { setHeader: (name: string, value: string) => void; end: (body: string) => void },
		next: () => void,
	) => {
		if (req.url === '/api/checkout' && req.method === 'POST') {
			setTimeout(() => {
				res.setHeader('Content-Type', 'application/json');
				res.end(JSON.stringify({ orderId: 'ord_1', discount: null }));
			}, 200);
			return;
		}
		if (req.url === '/api/recipients' && req.method === 'POST') {
			res.setHeader('Content-Type', 'application/json');
			res.end(
				JSON.stringify({
					payload: {
						id: 'rec_1',
						name: 'Pierre Mingels',
						wallet_address: '0x000000...',
						country: 'Hungary',
						type: 'INDIVIDUAL',
					},
				}),
			);
			return;
		}
		next();
	};
	return {
		name: 'mock-checkout-api',
		configureServer(server) {
			server.middlewares.use(handle);
		},
		configurePreviewServer(server) {
			server.middlewares.use(handle);
		},
	};
};

const rasputinEnabled = process.env.RASPUTIN_INSTRUMENT !== '0';
const dependencyCoverage =
	process.env.RASPUTIN_DEPENDENCY_COVERAGE === 'none' ||
	process.env.RASPUTIN_DEPENDENCY_COVERAGE === 'full' ||
	process.env.RASPUTIN_DEPENDENCY_COVERAGE === 'provenance'
		? process.env.RASPUTIN_DEPENDENCY_COVERAGE
		: 'provenance';
const sdkRoot = resolve(import.meta.dirname, '../..');

export default defineConfig({
	plugins: [
		...(rasputinEnabled
			? rasputin({
					dsn: 'http://rdn_local@localhost/local',
					environment: 'test',
					release: 'a39498e31207580763ebac2c752a82fdb30b133b',
					ingest: false,
					dependencyCoverage,
				})
			: []),
		mockCheckoutApi(),
	],
	resolve: {
		alias: {
			'@rasputin-ai/browser': resolve(sdkRoot, 'browser/src/index.ts'),
			'@rasputin-ai/core': resolve(sdkRoot, 'scripts/browser-core-entry.ts'),
		},
	},
	build: {
		minify: true,
	},
});
