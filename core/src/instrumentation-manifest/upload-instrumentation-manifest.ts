import type { TransportFetch } from '../transport/transport-types';
import type {
	InstrumentationManifestContent,
	SourceVerification,
} from './instrumentation-manifest-types';

type UploadInstrumentationManifestOptions = {
	url: string;
	projectApiKey: string;
	release: string;
	manifest: InstrumentationManifestContent;
	fetch?: TransportFetch;
};

/**
 * Fire-and-forget merge of static source metadata for this release.
 * Never throws — init and capture must not wait on this HTTP call.
 */
export const uploadInstrumentationManifest = async (
	options: UploadInstrumentationManifestOptions,
): Promise<{ ok: true; verification: SourceVerification } | { ok: false }> => {
	const release = options.release.trim();
	if (!release) return { ok: false };
	const fetchFn = options.fetch ?? globalThis.fetch;

	try {
		const response = await fetchFn(options.url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${options.projectApiKey}`,
				'Content-Type': 'application/json',
				Accept: 'application/json',
			},
			body: JSON.stringify({ release, manifest: options.manifest }),
		});
		if (!response.ok) return { ok: false };
		const body = (await response.json()) as {
			payload?: { verification?: SourceVerification };
		};
		const verification = body.payload?.verification;
		return verification ? { ok: true, verification } : { ok: false };
	} catch {
		return { ok: false };
	}
};
