/**
 * Keep in sync with `packages/~core/lib/parameterize-message.ts` (minus logging).
 * ⚠️ FINGERPRINT IDENTITY LOCKSTEP — message templates must match the server
 * or generic-Error burst buckets split from server groups.
 * SDK copy — no ~core dependency at publish time.
 */

const MAX_INPUT_LENGTH = 8192;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

type ReplacementRule = {
	token: string;
	pattern: RegExp;
	validate?: (match: string) => boolean;
};

const isIpAddress = (value: string): boolean => {
	if (IPV4.test(value)) return true;
	try {
		return new URL(`http://[${value}]`).hostname.length > 2;
	} catch {
		return false;
	}
};

const RULES: readonly ReplacementRule[] = [
	{
		token: 'email',
		pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63}\b/giu,
	},
	{
		token: 'url',
		pattern: /\b(?:https?|wss?):\/\/[^\s"'<>]+/giu,
	},
	{
		token: 'traceparent',
		pattern: /\b00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]\b/giu,
	},
	{
		token: 'aws_trace_id',
		pattern: /\b1-[0-9a-f]{8}-[0-9a-f]{24}\b/giu,
	},
	{
		token: 'uuid',
		pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/giu,
	},
	{
		token: 'timestamp',
		pattern: /\b\d{4}-\d{2}-\d{2}[T ][0-2]\d:[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu,
	},
	{
		token: 'mac',
		pattern: /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/giu,
	},
	{
		token: 'ip',
		pattern:
			/\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/giu,
		validate: isIpAddress,
	},
	{
		token: 'hash',
		pattern: /\b[0-9a-f]{16,128}\b/giu,
	},
	{
		token: 'hex',
		pattern: /\b0x[0-9a-f]+\b/giu,
	},
	{
		token: 'duration',
		pattern:
			/\b\d+(?:\.\d+)?\s?(?:ns|µs|us|ms|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?)\b/giu,
	},
	{
		token: 'id',
		pattern: /\b(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{8,}\b/giu,
	},
];

const normalizeForIdentity = (normalized: string): string => {
	try {
		return JSON.stringify(JSON.parse(normalized) as unknown);
	} catch {
		// not JSON
	}

	const lines = normalized.split('\n').filter((line) => line.trim());
	let result = lines.slice(0, 2).join('\n');
	if (result !== normalized) {
		result += '...';
	}

	return result;
};

export const parameterizeMessage = (rawMessage: string): string => {
	if (rawMessage.length > MAX_INPUT_LENGTH) return rawMessage;

	const normalized = rawMessage.normalize('NFKC').replace(/\r\n?/g, '\n').trim();
	let result = normalizeForIdentity(normalized);

	result = result.replace(/\b([A-Za-z_][\w.-]*)=(["'])(?:\\.|(?!\2).)*\2/gu, '$1=<string>');

	result = result.replace(/\b([A-Za-z_][\w.-]*)=(?:true|false)\b/giu, '$1=<bool>');

	for (const rule of RULES) {
		result = result.replace(rule.pattern, (match) => {
			if (rule.validate && !rule.validate(match)) {
				return match;
			}

			return `<${rule.token}>`;
		});
	}

	result = result
		.replace(/(?<![\w.])-?\d+\.\d+(?:e[+-]?\d+)?(?![\w.])/giu, '<float>')
		.replace(/(?<![\w.])-?\d+(?![\w.])/gu, '<int>');

	return result;
};
