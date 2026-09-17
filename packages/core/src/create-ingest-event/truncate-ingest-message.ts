const MAX_MESSAGE_BYTES = 8 * 1024;

const utf8Bytes = (value: string): number => Buffer.byteLength(value, 'utf8');

const truncateUtf8 = (value: string, maxBytes: number): string => {
	if (utf8Bytes(value) <= maxBytes) return value;
	let end = Math.min(value.length, maxBytes);
	while (end > 0 && utf8Bytes(value.slice(0, end)) > maxBytes) end--;
	return value.slice(0, end);
};

const truncation = (reason: string, extra: Record<string, unknown> = {}) => ({
	__rasputin_truncated: true,
	__reason: reason,
	...extra,
});

const mapJson = (
	value: unknown,
	maxStringChars: number,
	maxArrayItems: number | null,
	maxObjectKeys: number | null,
): unknown => {
	if (typeof value === 'string') {
		if (value.length <= maxStringChars) return value;
		if (maxStringChars <= 1) return value.slice(0, maxStringChars);
		return `${value.slice(0, maxStringChars - 1)}…`;
	}

	if (Array.isArray(value)) {
		const keep = maxArrayItems === null ? value.length : Math.min(value.length, maxArrayItems);
		const items = value
			.slice(0, keep)
			.map((item) => mapJson(item, maxStringChars, maxArrayItems, maxObjectKeys));
		if (keep < value.length) {
			items.push(truncation('max_array_elements', { __original_length: value.length }));
		}
		return items;
	}

	if (value && typeof value === 'object') {
		const entries = Object.entries(value);
		const keep = maxObjectKeys === null ? entries.length : Math.min(entries.length, maxObjectKeys);
		const out: Record<string, unknown> = {};
		for (const [key, child] of entries.slice(0, keep)) {
			out[key] = mapJson(child, maxStringChars, maxArrayItems, maxObjectKeys);
		}
		if (keep < entries.length) {
			Object.assign(out, truncation('max_object_keys', { __original_length: entries.length }));
		}
		return out;
	}

	return value;
};

const jsonIfFits = (value: unknown, maxBytes: number): string | null => {
	const json = JSON.stringify(value);
	return utf8Bytes(json) <= maxBytes ? json : null;
};

const boundJsonMessage = (value: object, maxBytes: number): string => {
	const fit = (
		maxStringChars: number,
		maxArrayItems: number | null,
		maxObjectKeys: number | null,
	) => jsonIfFits(mapJson(value, maxStringChars, maxArrayItems, maxObjectKeys), maxBytes);

	const longestStringsThatFit = (
		maxArrayItems: number | null,
		maxObjectKeys: number | null,
	): string | null => {
		let lo = 0;
		let hi = maxBytes;
		let best: string | null = null;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const candidate = fit(mid, maxArrayItems, maxObjectKeys);
			if (candidate) {
				best = candidate;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return best;
	};

	const withAllKeys = longestStringsThatFit(null, null);
	if (withAllKeys) return withAllKeys;

	const searchCount = (
		emptyFits: (count: number) => boolean,
		fillStrings: (count: number) => string | null,
	): string | null => {
		let lo = 0;
		let hi = 1;
		while (!emptyFits(hi) && hi < 1_048_576) hi *= 2;
		let best = 0;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if (emptyFits(mid)) {
				best = mid;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return fillStrings(best);
	};

	const withFewerArrayItems = searchCount(
		(count) => fit(0, count, null) !== null,
		(count) => longestStringsThatFit(count, null),
	);
	if (withFewerArrayItems) return withFewerArrayItems;

	return (
		searchCount(
			(count) => fit(0, 0, count) !== null,
			(count) => longestStringsThatFit(0, count),
		) ??
		JSON.stringify(
			Array.isArray(value)
				? [truncation('max_array_elements', { __original_length: value.length })]
				: truncation('max_object_keys', { __original_length: Object.keys(value).length }),
		)
	);
};

/** Byte-slice text; keep JSON object/array messages parseable within the ingest cap. */
export const truncateIngestMessage = (value: string, maxBytes = MAX_MESSAGE_BYTES): string => {
	if (utf8Bytes(value) <= maxBytes) return value;

	try {
		const parsed: unknown = JSON.parse(value);
		if (parsed !== null && typeof parsed === 'object') {
			const compact = JSON.stringify(parsed);
			if (utf8Bytes(compact) <= maxBytes) return compact;
			return boundJsonMessage(parsed, maxBytes);
		}
	} catch {
		// not JSON — fall through to a raw byte slice
	}

	return truncateUtf8(value, maxBytes);
};
