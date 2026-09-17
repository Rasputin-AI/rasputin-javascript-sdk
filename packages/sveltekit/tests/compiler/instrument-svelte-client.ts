import { classifyFunctions, instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { svelteClientPolicy } from '../../src/compiler/client-policy';

export const classifySvelteClient = (source: string, filePath: string) =>
	classifyFunctions(source, filePath, undefined, svelteClientPolicy);

export const instrumentSvelteClient = (
	source: string,
	filePath: string,
	options?: Parameters<typeof instrumentBrowserSource>[5],
) =>
	instrumentBrowserSource(source, filePath, undefined, undefined, 0, {
		...options,
		policy: svelteClientPolicy,
	});
