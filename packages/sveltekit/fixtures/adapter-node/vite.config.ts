import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { rasputin } from '../../src/vite/index.ts';

const sveltekitRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const packagesRoot = resolve(sveltekitRoot, '..');

export default defineConfig({
	plugins: [
		rasputin({
			release: 'abcdef0',
			environment: 'fixture',
			projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY,
			apiUrl: process.env.RASPUTIN_API_URL,
		}),
		sveltekit(),
	],
	resolve: {
		alias: [
			{
				find: /^@rasputin-ai\/node\/internal$/,
				replacement: resolve(packagesRoot, 'node/src/internal.ts'),
			},
			{
				find: /^@rasputin-ai\/sveltekit\/runtime\/node$/,
				replacement: resolve(sveltekitRoot, 'src/runtime/node.ts'),
			},
			{
				find: /^@rasputin-ai\/sveltekit\/client$/,
				replacement: resolve(sveltekitRoot, 'src/client/hooks.ts'),
			},
			{
				find: /^@rasputin-ai\/sveltekit\/vite$/,
				replacement: resolve(sveltekitRoot, 'src/vite/index.ts'),
			},
			{
				find: /^@rasputin-ai\/sveltekit$/,
				replacement: resolve(sveltekitRoot, 'src/index.ts'),
			},
		],
	},
});
