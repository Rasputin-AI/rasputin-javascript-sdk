import type { QueuedEvent, TransportPriority } from './transport-types';

const RANK: Record<TransportPriority, number> = {
	repeat: 0,
	summary: 1,
	first: 2,
};

/** Bounded queue — drops lower-priority items first when full. */
export const createQueue = (maxSize: number, maxBytes = 8 * 1024 * 1024) => {
	const items: QueuedEvent[] = [];
	const itemBytes: number[] = [];

	let enqueued = 0;
	let droppedIncoming = 0;
	let droppedQueued = 0;
	let queuedBytes = 0;

	let reservedBytes = 0;

	const estimateBytes = (item: QueuedEvent): number => {
		let bytes = 256;
		try {
			bytes = Buffer.byteLength(
				JSON.stringify(item.kind === 'event' ? item.event : item.summary),
				'utf8',
			);
		} catch {
			bytes = 256;
		}
		for (const frame of item.rawFrames) {
			try {
				bytes += Buffer.byteLength(JSON.stringify(frame), 'utf8');
			} catch {
				bytes += 64;
			}
		}
		return bytes;
	};

	const dropAt = (index: number) => {
		const bytes = itemBytes[index] ?? 0;
		items.splice(index, 1);
		itemBytes.splice(index, 1);
		queuedBytes = Math.max(0, queuedBytes - bytes);
		droppedQueued++;
	};

	const oldestLowestIndex = () => {
		let best = 0;
		for (let i = 1; i < items.length; i++) {
			const current = items[i];
			const champion = items[best];
			if (!current || !champion) continue;
			if (RANK[current.priority] < RANK[champion.priority]) best = i;
		}
		return best;
	};

	const enqueue = (item: QueuedEvent) => {
		const bytes = item.encodedBytes ?? estimateBytes(item);
		item.encodedBytes = bytes;
		if (bytes > maxBytes) {
			droppedIncoming++;
			return;
		}
		while (items.length >= maxSize || queuedBytes + reservedBytes + bytes > maxBytes) {
			if (items.length === 0) {
				droppedIncoming++;
				return;
			}
			const victimIndex = oldestLowestIndex();
			const victim = items[victimIndex];
			if (!victim) break;
			if (RANK[item.priority] < RANK[victim.priority]) {
				droppedIncoming++;
				return;
			}
			dropAt(victimIndex);
		}
		items.push(item);
		itemBytes.push(bytes);
		queuedBytes += bytes;
		enqueued++;
	};

	const drain = (count: number, maxBytes?: number): QueuedEvent[] => {
		if (maxBytes === undefined) {
			const drained = items.splice(0, count);
			const drainedSizes = itemBytes.splice(0, count);
			for (const size of drainedSizes) queuedBytes = Math.max(0, queuedBytes - size);
			return drained;
		}
		const drained: QueuedEvent[] = [];
		let bytes = 0;
		while (items.length > 0 && drained.length < count) {
			const next = itemBytes[0] ?? 0;
			if (drained.length > 0 && bytes + next > maxBytes) break;
			const item = items.shift();
			itemBytes.shift();
			if (!item) break;
			drained.push(item);
			bytes += next;
			queuedBytes = Math.max(0, queuedBytes - next);
		}
		return drained;
	};

	return {
		enqueue,
		drain,
		setReservedBytes: (bytes: number) => {
			reservedBytes = Math.max(0, bytes);
		},
		size: () => items.length,
		getStats: () => ({
			queued: items.length,
			enqueued,
			droppedIncoming,
			droppedQueued,
			droppedTotal: droppedIncoming + droppedQueued,
		}),
		clear: () => {
			items.length = 0;
			itemBytes.length = 0;
			queuedBytes = 0;
		},
	};
};
