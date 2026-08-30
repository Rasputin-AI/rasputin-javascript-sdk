/**
 * A plain capped array can retain only half of a call and produce a misleading tree. This buffer
 * preserves enter/terminal pairs and valid parent links while evicting older completed leaves, which
 * keeps truncated snapshots usable by investigations and source-addressable debugging UIs.
 */
import type { ExecutionEvent, ExecutionFunctionEnterEvent } from './execution-recorder-types';

export class CallAwareEventBuffer {
	private readonly items: ExecutionEvent[] = [];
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

	append(event: ExecutionEvent): boolean {
		if (this.items.length + this.openCallIds.size + 1 > this.capacity) {
			this.dropped++;
			return false;
		}

		this.items.push(event);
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

	values(): ExecutionEvent[] {
		return [...this.items];
	}

	contains(target: ExecutionEvent): boolean {
		return this.items.includes(target);
	}

	private evictCompletedLeafOrSummary(): boolean {
		const summaryIndex = this.items.findIndex(
			(event) => event.type === 'function_calls_suppressed',
		);
		if (summaryIndex >= 0) {
			this.items.splice(summaryIndex, 1);
			this.dropped++;
			return true;
		}

		const parentCallIds = new Set<number>();
		for (const event of this.items) {
			if (
				(event.type === 'function_enter' || event.type === 'function_calls_suppressed') &&
				event.parentCallId !== undefined
			) {
				parentCallIds.add(event.parentCallId);
			}
		}

		for (let index = 0; index < this.items.length; index++) {
			const event = this.items[index];
			if (
				event?.type !== 'function_enter' ||
				this.openCallIds.has(event.callId) ||
				parentCallIds.has(event.callId)
			) {
				continue;
			}

			const terminalIndex = this.items.findIndex(
				(candidate) =>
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
