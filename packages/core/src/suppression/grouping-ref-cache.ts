const GROUPING_REF_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

type Entry = {
	groupingRef: string;
	expiresAt: number;
};

export const createGroupingRefCache = (maxSize = 2_000) => {
	const byBurstKey = new Map<string, Entry>();

	const get = (burstKey: string, now = Date.now()): string | null => {
		const entry = byBurstKey.get(burstKey);
		if (!entry || entry.expiresAt <= now) {
			if (entry) byBurstKey.delete(burstKey);
			return null;
		}
		byBurstKey.delete(burstKey);
		byBurstKey.set(burstKey, entry);
		return entry.groupingRef;
	};

	const set = (burstKey: string, groupingRef: string, now = Date.now()): void => {
		byBurstKey.delete(burstKey);
		byBurstKey.set(burstKey, { groupingRef, expiresAt: now + GROUPING_REF_TTL_MS });
		while (byBurstKey.size > maxSize) {
			const oldest = byBurstKey.keys().next().value;
			if (oldest === undefined) break;
			byBurstKey.delete(oldest);
		}
	};

	const getOrCreate = (burstKey: string, now = Date.now()): string => {
		const existing = get(burstKey, now);
		if (existing) return existing;
		const groupingRef = crypto.randomUUID();
		set(burstKey, groupingRef, now);
		return groupingRef;
	};

	return { get, set, getOrCreate };
};
