import {
	PUBLISHABLE_PACKAGES,
	readPackageJson,
	readSdkManifest,
	type SdkPackageJson,
	type SdkPackageName,
} from './sdk-packages';

const expectedDeps: Record<SdkPackageName, Partial<Record<string, string>>> = {
	core: {},
	node: { '@rasputin-ai/core': 'version' },
	elysia: { '@rasputin-ai/core': 'version', '@rasputin-ai/node': 'version' },
	express: { '@rasputin-ai/core': 'version', '@rasputin-ai/node': 'version' },
	fastify: { '@rasputin-ai/core': 'version', '@rasputin-ai/node': 'version' },
	hono: { '@rasputin-ai/core': 'version', '@rasputin-ai/node': 'version' },
	koa: { '@rasputin-ai/core': 'version', '@rasputin-ai/node': 'version' },
	sveltekit: {
		'@rasputin-ai/core': 'version',
		'@rasputin-ai/node': 'version',
	},
};

export type SdkLockstepManifests = Record<SdkPackageName, SdkPackageJson> & {
	sdk: { version: string };
};

const readLockstepManifests = (): SdkLockstepManifests => ({
	sdk: readSdkManifest(),
	core: readPackageJson('core'),
	node: readPackageJson('node'),
	elysia: readPackageJson('elysia'),
	express: readPackageJson('express'),
	fastify: readPackageJson('fastify'),
	hono: readPackageJson('hono'),
	koa: readPackageJson('koa'),
	sveltekit: readPackageJson('sveltekit'),
});

/** Validate an immutable package snapshot so tests never rewrite publishable manifests in place. */
export const collectLockstepErrorsFrom = (manifests: SdkLockstepManifests): string[] => {
	const versions = Object.fromEntries(
		PUBLISHABLE_PACKAGES.map((name) => [name, manifests[name].version]),
	) as Record<SdkPackageName, string>;

	const errors: string[] = [];
	const unique = new Set(Object.values(versions));
	if (unique.size !== 1) {
		errors.push(
			`SDK versions must match: ${PUBLISHABLE_PACKAGES.map((name) => `${name}@${versions[name]}`).join(', ')}`,
		);
	}

	const version = versions.core;
	if (manifests.sdk.version !== version) {
		errors.push(`package.json must be version ${version} (found ${manifests.sdk.version})`);
	}

	for (const name of PUBLISHABLE_PACKAGES) {
		const pkg = manifests[name];
		for (const [dep, expected] of Object.entries(expectedDeps[name])) {
			const actual = pkg.dependencies?.[dep];
			const want = expected === 'version' ? version : expected;
			if (actual !== want) {
				errors.push(`${pkg.name} must depend on ${dep}@${want} (found ${actual ?? 'missing'})`);
			}
		}
	}

	return errors;
};

export const collectLockstepErrors = (): string[] =>
	collectLockstepErrorsFrom(readLockstepManifests());

if (import.meta.main) {
	const errors = collectLockstepErrors();
	if (errors.length > 0) {
		for (const error of errors) console.error(error);
		process.exit(1);
	}
	console.log(`SDK lockstep versions OK (${readPackageJson('core').version})`);
}
