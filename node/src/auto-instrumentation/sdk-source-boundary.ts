import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The source and built preload entries both live two directories below the Node package root.
 * Excluding its parent protects every sibling Rasputin package when package managers resolve a
 * workspace/link to physical source paths instead of a conventional node_modules/dist location.
 */
export const sdkPackageScopeRootFrom = (instrumentEntryUrl: string): string =>
	resolve(dirname(fileURLToPath(instrumentEntryUrl)), '../../..');
