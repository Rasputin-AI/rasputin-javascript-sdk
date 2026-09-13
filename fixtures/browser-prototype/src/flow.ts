import { createHostileObject } from './hostile.ts';
import { noteStateRead, noteStateWrite } from './notes.ts';
import { clearSchedulingProbes, markScheduling } from './probes.ts';
import { state } from './state.ts';

export type FailMode = 'none' | 'channel' | 'late' | 'awaited';

let failMode: FailMode = 'none';

export const setFailMode = (mode: FailMode) => {
	failMode = mode;
};

export const prime = () => {
	const note = 'primed-null-discount';
	state.seeded = true;
	state.note = note;
	state.cartId = 'cart-1';
	state.discount = null;
	noteStateWrite('state.note', note);
	noteStateWrite('state.cartId', 'cart-1');
	noteStateWrite('state.discount', null);
	return note;
};

const applyOrder = (orderId: string) => {
	state.orderId = orderId;
	noteStateWrite('state.orderId', orderId);
	return orderId;
};

const tick = (n: number) => n;

const afterMicro = (orderId: string) => {
	markScheduling('queueMicrotask');
	return orderId;
};

const afterChannel = (orderId: string) => {
	markScheduling('messagechannel');
	if (failMode === 'channel') {
		const discount = state.discount;
		noteStateRead('state.discount', discount);
		return Function('d', 'return d.code')(discount);
	}
	return orderId;
};

const afterRaf = (orderId: string) => {
	markScheduling('raf');
	return orderId;
};

const scheduleLateFailure = () => {
	setTimeout(() => {
		markScheduling('setTimeout');
		if (failMode !== 'late') return;
		void import('./explode.ts').then((mod) => {
			markScheduling('dynamic-import');
			mod.explode();
		});
	}, 500);
};

export const checkout = async (cartId: string, extra?: unknown) => {
	clearSchedulingProbes();
	markScheduling('sync-start');
	const raced = await Promise.race([
		fetch('/api/checkout', { method: 'POST', body: cartId }),
		new Promise<Response>((resolve) => {
			setTimeout(() => resolve(new Response('{}')), 2_000);
		}),
	]);
	markScheduling('after-fetch');
	try {
		await Promise.reject(new Error('rejected-await'));
	} catch {
		markScheduling('after-rejected-await');
	} finally {
		void extra;
	}
	const data: { orderId: string; discount: { code: string } | null } = await raced.json();
	markScheduling('after-json');
	applyOrder(data.orderId);
	if (failMode === 'awaited') {
		const { explode } = await import('./explode.ts');
		markScheduling('dynamic-import-awaited');
		explode();
	}
	queueMicrotask(() => afterMicro(data.orderId));
	const channel = new MessageChannel();
	channel.port1.onmessage = () => afterChannel(data.orderId);
	channel.port2.postMessage(data.orderId);
	requestAnimationFrame(() => afterRaf(data.orderId));
	for (let index = 0; index < 12; index++) tick(index);
	scheduleLateFailure();
	markScheduling('sync-end');
	return data.orderId;
};

export const overlapCheckout = () => checkout('overlap');

export const stopPropCheckout = (event: Event) => {
	event.stopPropagation();
	return checkout('stopped');
};

export const hostileCheckout = () => {
	const { proxy, counts } = createHostileObject();
	Reflect.set(globalThis, '__hostileCounts', counts);
	return checkout('hostile', proxy);
};

export const takeCaptured = (
	event: Event,
	node: Node,
	response: Response,
	request: Request,
	proxy: unknown,
	thenable: unknown,
	coercible: unknown,
) => {
	void event;
	void node;
	void response;
	void request;
	void proxy;
	void thenable;
	void coercible;
	return 1;
};
