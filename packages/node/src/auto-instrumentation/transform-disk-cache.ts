/**
 * Load-time hooks transform the same files on every process start. A bounded disk cache keeps that
 * work off the startup path after the first successful rewrite.
 */
import { createHash } from 'node:crypto';
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type FunctionMetricsDeclaration, sourceLocatorFromFile } from '@rasputin-ai/core';
import type {
	InstrumentationManifestDelta,
	RawManifestFunction,
	TransformedSource,
	TransformSourceOptions,
} from '@rasputin-ai/instrumentation';
import { transformSource } from '@rasputin-ai/instrumentation';
import { SDK_VERSION } from '../sdk-meta';
import { sourceMapPayloadForCache } from './source-map-locations';

type CachedFunction = Omit<RawManifestFunction, 'paramNames'> & { paramNames: string[] };

type CachedTransform = {
	code: string;
	delta: {
		functions: CachedFunction[];
		callSites: InstrumentationManifestDelta['callSites'];
		destructures: InstrumentationManifestDelta['destructures'];
	};
	declarations?: FunctionMetricsDeclaration[];
};

const projectCacheDir = (): string | undefined => {
	let directory = process.cwd();
	for (let depth = 0; depth < 10; depth++) {
		const modules = join(directory, 'node_modules');
		try {
			if (statSync(modules).isDirectory()) {
				return join(modules, '.cache', 'rasputin-transform', SDK_VERSION);
			}
		} catch {
			// Keep walking toward the filesystem root.
		}
		const parent = dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	return undefined;
};

export const resolveTransformCacheDir = (): string =>
	process.env.RASPUTIN_TRANSFORM_CACHE_DIR ??
	projectCacheDir() ??
	join(homedir(), '.cache', 'rasputin', 'transform', SDK_VERSION);

const defaultCacheLimit = () => {
	const parsed = Number(process.env.RASPUTIN_TRANSFORM_CACHE_MAX);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : 256;
};

const cacheEnabled = () => process.env.RASPUTIN_TRANSFORM_CACHE !== '0';

const directoryIsWorldWritable = (directory: string): boolean => {
	try {
		const stats = lstatSync(directory);
		return !stats.isDirectory() || (stats.mode & 0o002) !== 0;
	} catch {
		return true;
	}
};

const directoryOwnerTrusted = (directory: string): boolean => {
	if (process.platform === 'win32') return true;
	try {
		const stats = lstatSync(directory);
		const uid = process.getuid?.();
		if (uid === undefined) return true;
		return stats.uid === uid;
	} catch {
		return false;
	}
};

const ensureTrustedCacheDir = (directory: string, explicit: boolean): boolean => {
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		try {
			chmodSync(directory, 0o700);
		} catch {
			// Windows and some filesystems ignore POSIX modes.
		}
		const stats = lstatSync(directory);
		if (!stats.isDirectory()) return false;
		if (explicit) return true;
		if (process.platform === 'win32') return true;
		return !directoryIsWorldWritable(directory) && directoryOwnerTrusted(directory);
	} catch {
		return false;
	}
};

const identityCacheToken = (filePath: string, metricsRequested: boolean): string => {
	if (!metricsRequested) return 'no-metrics';
	const locator = sourceLocatorFromFile(filePath);
	return `metrics-manifest-v1\0${locator?.packageName ?? ''}\0${locator?.packageRelativePath ?? ''}`;
};

const cacheKey = (
	source: string,
	filePath: string,
	verifyTransform: boolean,
	metricsRequested: boolean,
): string =>
	createHash('sha256')
		.update(SDK_VERSION)
		.update('\0')
		.update(filePath)
		.update('\0')
		.update(source)
		.update('\0')
		.update(sourceMapPayloadForCache(filePath, source))
		.update('\0')
		.update(verifyTransform ? '1' : '0')
		.update('\0')
		.update(identityCacheToken(filePath, metricsRequested))
		.digest('hex');

const revive = (cached: CachedTransform): TransformedSource => ({
	code: cached.code,
	delta: {
		functions: cached.delta.functions.map((fn) => ({
			...fn,
			instrumented: fn.instrumented !== false,
			paramNames: new Set(fn.paramNames),
		})),
		callSites: cached.delta.callSites,
		destructures: cached.delta.destructures,
	},
	...(cached.declarations ? { declarations: cached.declarations } : {}),
});

const persistable = (result: TransformedSource, metricsRequested: boolean): CachedTransform => ({
	code: result.code,
	delta: {
		functions: result.delta.functions.map((fn) => ({
			...fn,
			paramNames: [...fn.paramNames],
		})),
		callSites: result.delta.callSites,
		destructures: result.delta.destructures,
	},
	...(metricsRequested || result.declarations ? { declarations: result.declarations ?? [] } : {}),
});

const evictOldest = (directory: string, keep: number) => {
	const entries = readdirSync(directory)
		.map((name) => {
			const path = join(directory, name);
			try {
				return { path, mtime: statSync(path).mtimeMs };
			} catch {
				return undefined;
			}
		})
		.filter((entry): entry is { path: string; mtime: number } => entry !== undefined)
		.sort((left, right) => left.mtime - right.mtime);
	while (entries.length > keep) {
		const oldest = entries.shift();
		if (!oldest) break;
		try {
			unlinkSync(oldest.path);
		} catch {
			// Another process may have already removed it.
		}
	}
};

const readCache = (directory: string, key: string): TransformedSource | undefined => {
	try {
		const parsed = JSON.parse(
			readFileSync(join(directory, `${key}.json`), 'utf8'),
		) as CachedTransform;
		if (typeof parsed.code !== 'string' || !parsed.delta) return undefined;
		return revive(parsed);
	} catch {
		return undefined;
	}
};

const writeCache = (
	directory: string,
	key: string,
	result: TransformedSource,
	limit: number,
	metricsRequested: boolean,
) => {
	try {
		const path = join(directory, `${key}.json`);
		writeFileSync(path, JSON.stringify(persistable(result, metricsRequested)), { mode: 0o600 });
		try {
			chmodSync(path, 0o600);
		} catch {
			// Windows and some filesystems ignore POSIX modes.
		}
		evictOldest(directory, limit);
	} catch {
		// Cache is a startup optimization. A full or unwritable disk must not block loading.
	}
};

export const transformSourceCached = (
	source: string,
	options: TransformSourceOptions,
	cache: { directory?: string; limit?: number } = {},
): TransformedSource | undefined => {
	const transformOptions = {
		...options,
		verifyTransform: options.verifyTransform ?? process.env.RASPUTIN_VERIFY_TRANSFORM !== '0',
	};
	if (!cacheEnabled()) return transformSource(source, transformOptions);

	const explicit = cache.directory !== undefined;
	const directory = cache.directory ?? resolveTransformCacheDir();
	if (!ensureTrustedCacheDir(directory, explicit)) {
		return transformSource(source, transformOptions);
	}
	const metricsRequested = transformOptions.functionMetrics === true;

	const key = cacheKey(
		source,
		options.filePath,
		transformOptions.verifyTransform === true,
		metricsRequested,
	);

	const hit = readCache(directory, key);
	if (hit && !(metricsRequested && hit.declarations === undefined)) return hit;
	const result = transformSource(source, transformOptions);
	if (result) {
		writeCache(directory, key, result, cache.limit ?? defaultCacheLimit(), metricsRequested);
	}
	return result;
};
