import { safeSerialize } from '../../src/execution-recorder/safe-serialize';

let prepareCalls = 0;
const previous = Error.prepareStackTrace;
Error.prepareStackTrace = (error, frames) => {
	prepareCalls += 1;
	return previous ? previous(error, frames) : String(error);
};

try {
	const error = safeSerialize(new Error('hook')) as { stack?: unknown };
	const view = safeSerialize(new DataView(new ArrayBuffer(64), 8, 16)) as {
		__rasputin_type?: string;
		byteLength?: number;
	};
	const dom =
		typeof DOMException === 'undefined'
			? { skipped: true }
			: (safeSerialize(new DOMException('denied', 'NotAllowedError')) as {
					__rasputin_type?: string;
					name?: string;
					message?: unknown;
				});
	process.stdout.write(
		'RASPUTIN_FREEZE' +
			JSON.stringify({
				prepareCalls,
				errorStackIsCustom: error.stack === 'custom',
				dataView: view,
				dom,
			}),
	);
} finally {
	Error.prepareStackTrace = previous;
}
