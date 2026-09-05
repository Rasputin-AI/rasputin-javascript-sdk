import { readPackageJson, readSdkManifest } from './sdk-packages';

export const parseSdkTag = (tag: string): string | null => {
	const normalized = tag.replace(/^refs\/tags\//, '');
	const match = normalized.match(/^sdk-v(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)$/);
	return match?.[1] ?? null;
};

export const collectTagVersionErrors = (tag: string): string[] => {
	const version = parseSdkTag(tag);
	if (!version) {
		return [`invalid SDK release tag "${tag}" (expected sdk-vX.Y.Z or sdk-vX.Y.Z-beta.N)`];
	}

	const errors: string[] = [];
	const coreVersion = readPackageJson('core').version;
	if (coreVersion !== version) {
		errors.push(`tag sdk-v${version} but @rasputin-ai/core is ${coreVersion}`);
	}

	const manifestVersion = readSdkManifest().version;
	if (manifestVersion !== version) {
		errors.push(`tag sdk-v${version} but package.json is ${manifestVersion}`);
	}

	return errors;
};

if (import.meta.main) {
	const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME;
	if (!tag) {
		console.error('usage: verify-tag-version.ts <sdk-vX.Y.Z or sdk-vX.Y.Z-beta.N>');
		process.exit(1);
	}

	const errors = collectTagVersionErrors(tag);
	if (errors.length > 0) {
		for (const error of errors) console.error(error);
		process.exit(1);
	}

	console.log(`SDK tag matches package version (${parseSdkTag(tag)})`);
}
