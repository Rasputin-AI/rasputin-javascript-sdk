/**
 * A plain capped array can retain only half of a call and produce a misleading tree. This buffer
 * preserves enter/terminal pairs and valid parent links while evicting older completed leaves, which
 * keeps truncated snapshots usable by investigations and source-addressable debugging UIs.
 */
import type { ExecutionEvent, ExecutionFunctionEnterEvent } from './execution-recorder-types';

export type CompactSuppression = {
	count: number;
	firstTimestampNs: bigint;
	lastTimestampNs: bigint;
	totalDurationNs: bigint;
	functionId: string;
	parentCallId?: number;
	retainedSlot?: SuppressionPlaceholder;
};

export type SuppressionPlaceholder = {
	kind: 'suppressed';
	group: CompactSuppression;
};

export type BufferItem = ExecutionEvent | SuppressionPlaceholder;

export const isSuppressionPlaceholder = (item: BufferItem): item is SuppressionPlaceholder =>
	'kind' in item && item.kind === 'suppressed';

export class CallAwareEventBuffer {
	private readonly items: BufferItem[] = [];
	private readonly openCallIds = new Set<number>();

	dropped = 0;

	constructor(private readonly capacity: number) {}

	canStartCall(): boolean {
		return this.items.length + this.openCallIds.size + 2 <= this.capacity;
	}

	startCall(event: ExecutionFunctionEnterEvent) {
		this.items.push(event);
		this.openCallIds.add(event.callId);
	}

	finishCall(event: ExecutionEvent) {
		if (event.type !== 'function_exit' && event.type !== 'function_throw') return;
		if (!this.openCallIds.delete(event.callId)) return;
		this.items.push(event);
	}

	dropCall() {
		this.dropped += 2;
	}

	appendSuppressed(group: CompactSuppression): boolean {
		if (this.items.length + this.openCallIds.size + 1 > this.capacity) {
			this.dropped++;
			return false;
		}

		const placeholder: SuppressionPlaceholder = { kind: 'suppressed', group };
		this.items.push(placeholder);
		group.retainedSlot = placeholder;
		return true;
	}

	forceCompletedCall(enter: ExecutionFunctionEnterEvent, terminal: ExecutionEvent): boolean {
		while (this.items.length + this.openCallIds.size + 2 > this.capacity) {
			if (!this.evictCompletedLeafOrSummary()) {
				this.dropCall();
				return false;
			}
		}

		this.items.push(enter, terminal);
		return true;
	}

	values(): BufferItem[] {
		return [...this.items];
	}

	private evictCompletedLeafOrSummary(): boolean {
		const summaryIndex = this.items.findIndex((item) => isSuppressionPlaceholder(item));
		if (summaryIndex >= 0) {
			const summary = this.items[summaryIndex];
			if (summary && isSuppressionPlaceholder(summary)) summary.group.retainedSlot = undefined;
			this.items.splice(summaryIndex, 1);
			this.dropped++;
			return true;
		}

		const parentCallIds = new Set<number>();
		for (const item of this.items) {
			const parentCallId = isSuppressionPlaceholder(item)
				? item.group.parentCallId
				: item.type === 'function_enter'
					? item.parentCallId
					: undefined;
			if (parentCallId !== undefined) parentCallIds.add(parentCallId);
		}

		for (let index = 0; index < this.items.length; index++) {
			const event = this.items[index];
			if (
				!event ||
				isSuppressionPlaceholder(event) ||
				event.type !== 'function_enter' ||
				this.openCallIds.has(event.callId) ||
				parentCallIds.has(event.callId)
			) {
				continue;
			}

			const terminalIndex = this.items.findIndex(
				(candidate) =>
					!isSuppressionPlaceholder(candidate) &&
					(candidate.type === 'function_exit' || candidate.type === 'function_throw') &&
					candidate.callId === event.callId,
			);
			if (terminalIndex < 0) continue;

			// Preserve complete call pairs and parent links. An orphaned half-call is worse than
			// losing an older completed leaf when a later throw must remain explainable.
			this.items.splice(Math.max(index, terminalIndex), 1);
			this.items.splice(Math.min(index, terminalIndex), 1);
			this.dropped += 2;
			return true;
		}

		return false;
	}
}
