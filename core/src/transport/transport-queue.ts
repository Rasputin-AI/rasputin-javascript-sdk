import type { QueuedEvent, TransportPriority } from './transport-types';

const RANK: Record<TransportPriority, number> = {
	repeat: 0,
	summary: 1,
	first: 2,
};

/** Bounded queue — drops lower-priority items first when full. */
export const createQueue = (maxSize: number) => {
	const items: QueuedEvent[] = [];

	let enqueued = 0;
	let droppedIncoming = 0;
	let droppedQueued = 0;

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
		while (items.length >= maxSize) {
			const victimIndex = oldestLowestIndex();
			const victim = items[victimIndex];
			if (!victim) break;
			if (RANK[item.priority] < RANK[victim.priority]) {
				droppedIncoming++;
				return; // drop incoming
			}
			items.splice(victimIndex, 1);
			droppedQueued++;
		}
		items.push(item);
		enqueued++;
	};

	const drain = (count: number): QueuedEvent[] => items.splice(0, count);

	return {
		enqueue,
		drain,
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
		},
	};
};
