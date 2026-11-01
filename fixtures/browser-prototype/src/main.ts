import { RasputinInit } from '@rasputin-ai/browser';
import {
	checkout,
	hostileCheckout,
	overlapCheckout,
	prime,
	setFailMode,
	stopPropCheckout,
	takeCaptured,
} from './flow.ts';
import {
	createCoercible,
	createGetterObject,
	createHostileObject,
	createThenable,
} from './hostile.ts';
import { installVisibilityProbe, schedulingProbes, visibilityHits } from './probes.ts';
import { explodeRecipient, submitRecipient } from './recipient.ts';
import {
	asyncKeep,
	keepPromise,
	microtaskOrder,
	raceSameTick,
	rejectedAwaitOrder,
	semanticsThis,
	throwIdentity,
} from './semantics.ts';
import { state } from './state.ts';
import { runAnimation, runCallHeavy } from './workloads.ts';

RasputinInit({
	dsn: 'http://rdn_local@localhost/local',
	environment: 'local',
	release: 'a39498e31207580763ebac2c752a82fdb30b133b',
	logSuccess: false,
});

installVisibilityProbe();

const bind = (id: string, handler: (event: Event) => void) => {
	const node = document.getElementById(id);
	if (!node) return;
	node.addEventListener('click', handler);
};

bind('prime', () => {
	prime();
});
bind('checkout', () => {
	void checkout(state.cartId || 'cart-anon').catch((error: unknown) => {
		Reflect.set(globalThis, '__rasputinLastError', error);
	});
});
bind('overlap', () => {
	void overlapCheckout().catch((error: unknown) => {
		Reflect.set(globalThis, '__rasputinLastError', error);
	});
});
bind('stop', (event) => {
	void stopPropCheckout(event).catch((error: unknown) => {
		Reflect.set(globalThis, '__rasputinLastError', error);
	});
});
bind('hostile', () => {
	void hostileCheckout().catch((error: unknown) => {
		Reflect.set(globalThis, '__rasputinLastError', error);
	});
});
bind('heavy', () => {
	Reflect.set(globalThis, '__rasputinLastHeavy', runCallHeavy(8_000));
});
bind('fps', () => {
	void runAnimation(2_000).then((result) => {
		Reflect.set(globalThis, '__rasputinLastFps', result);
	});
});
bind('recipient', () => {
	void explodeRecipient().catch((error: unknown) => {
		Reflect.set(globalThis, '__rasputinLastError', error);
	});
});

const form = document.getElementById('pay');
form?.addEventListener('submit', (event) => {
	event.preventDefault();
	void checkout('submit').catch((error: unknown) => {
		Reflect.set(globalThis, '__rasputinLastError', error);
	});
});

window.addEventListener('error', (event) => {
	Reflect.set(globalThis, '__rasputinLastError', event.error);
});
window.addEventListener('unhandledrejection', (event) => {
	Reflect.set(globalThis, '__rasputinLastError', event.reason);
});

const callRuntime = (name: string, ...args: unknown[]) => {
	const runtime = Reflect.get(globalThis, '__rasputinRuntime');
	if (!runtime || typeof runtime !== 'object' || !(name in runtime)) return undefined;
	const method = Reflect.get(runtime, name);
	if (typeof method !== 'function') return undefined;
	return method(...args);
};

const lastErrorSnapshot = () =>
	callRuntime('getErrorState', Reflect.get(globalThis, '__rasputinLastError'));

const lastState = () => callRuntime('getState');

const lastHistory = () => callRuntime('getHistory');

const runCaptureProbe = () => {
	const hostile = createHostileObject();
	const getter = createGetterObject();
	const thenable = createThenable();
	const coercible = createCoercible();
	const event = new Event('click');
	const node = document.createElement('div');
	const response = new Response('{}');
	const request = new Request('/api/checkout', { method: 'POST' });
	const before = {
		proxy: { ...hostile.counts },
		getter: getter.reads(),
		thenable: thenable.reads(),
		coercible: coercible.counts(),
	};
	takeCaptured(event, node, response, request, hostile.proxy, thenable.thenable, coercible.object);
	return {
		before,
		after: {
			proxy: { ...hostile.counts },
			getter: getter.reads(),
			thenable: thenable.reads(),
			coercible: coercible.counts(),
		},
	};
};

const runSemantics = async () => {
	const shared = Promise.resolve(1);
	const error = new Error('same');
	let thrown: unknown;
	try {
		throwIdentity(error);
	} catch (caught) {
		thrown = caught;
	}
	return {
		thisResult: semanticsThis.add(3),
		syncPromiseSame: keepPromise(shared) === shared,
		asyncWrapped: (await asyncKeep(shared)) === 1,
		raceWinner: await Promise.race([raceSameTick(), Promise.resolve('other')]),
		rejectedOrder: await rejectedAwaitOrder(),
		microtaskOrder: await microtaskOrder(),
		thrownIsSame: thrown === error,
	};
};

Reflect.set(window, '__rasputinFixture', {
	prime,
	checkout,
	submitRecipient,
	explodeRecipient,
	overlapCheckout,
	stopPropCheckout,
	hostileCheckout,
	setFailMode,
	state,
	schedulingProbes,
	visibilityHits,
	runCallHeavy,
	runAnimation,
	runCaptureProbe,
	runSemantics,
	lastErrorSnapshot,
	lastState,
	lastHistory,
	lastError: () => Reflect.get(globalThis, '__rasputinLastError'),
	errorStack: () => {
		const error = Reflect.get(globalThis, '__rasputinLastError');
		if (error && typeof error === 'object' && 'stack' in error && typeof error.stack === 'string') {
			return error.stack;
		}
		return undefined;
	},
});
