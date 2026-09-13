export type SchedulingMark = {
	at: string;
	hasWindowEvent: boolean;
	eventType?: string;
	visibility: string;
};

export const schedulingProbes: SchedulingMark[] = [];

export const clearSchedulingProbes = () => {
	schedulingProbes.length = 0;
};

export const markScheduling = (at: string) => {
	const root = globalThis as typeof globalThis & { window?: { event?: Event } };
	const event = root.window?.event;
	schedulingProbes.push({
		at,
		hasWindowEvent: !!event,
		...(event && typeof event.type === 'string' ? { eventType: event.type } : {}),
		visibility: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
	});
};

export const visibilityHits: Array<{ hidden: boolean; hasWindowEvent: boolean }> = [];

export const installVisibilityProbe = () => {
	if (typeof document === 'undefined') return;
	document.addEventListener('visibilitychange', () => {
		visibilityHits.push({
			hidden: document.hidden,
			hasWindowEvent: !!window.event,
		});
	});
};
