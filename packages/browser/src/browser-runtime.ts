import { createBrowserRecorder } from './browser-recorder';
import type {
	BrowserInitOptions,
	BrowserRuntimeState,
	ExecutionSnapshot,
	HistoryRecord,
} from './browser-runtime-types';
import { passthroughKnownLiteral, rememberKnownLiteral } from './captured-value';
import { installBrowserExecutionRuntime } from './install-browser-runtime';
import {
	adoptAsyncJsonPromise,
	createProvenanceHandle,
	invokeNativeJsonMethod,
	passthroughAdopt,
	passthroughJsonAwait,
	passthroughNativeJsonMethod,
	passthroughProvenanceHandle,
	tagJsonAwaitResult,
} from './native-json-producer';

type ReactiveRecorder = {
	reactiveRegister: (entries: unknown) => void;
	reactiveHit: (id: number) => boolean;
	reactiveLeave: (id: number, value?: unknown) => unknown;
	reactiveThrow: (id: number, error: unknown) => void;
	reactiveDone: () => void;
};

type InstalledRuntime = {
	getState: () => BrowserRuntimeState;
	getErrorState: (error: unknown) => ExecutionSnapshot | undefined;
	getHistory: () => HistoryRecord[];
	noteStateWrite: (key: string, value: unknown) => void;
	noteStateRead: (key: string, value: unknown) => void;
	registerIdentities: (items: NonNullable<BrowserInitOptions['identities']>) => void;
	reset: () => void;
	uninstall: () => void;
};

let installed: InstalledRuntime | undefined;
const pendingIdentities: NonNullable<BrowserInitOptions['identities']> = [];

const OBSERVE_SYMBOL = Symbol.for('rasputin.observe.v1');
const OBSERVE_NAME = '__rasputinO';
const STRUCT_NAME = '__rasputinK';
const JSON_METHOD_NAME = '__rasputinM';
const JSON_AWAIT_NAME = '__rasputinA';
const JSON_ADOPT_NAME = '__rasputinP';
const PROVENANCE_HANDLE_NAME = '__rasputinN';
const REACTIVE_HIT = '__rasputinR';
const REACTIVE_LEAVE = '__rasputinL';
const REACTIVE_THROW = '__rasputinT';
const REACTIVE_DONE = '__rasputinD';
const REACTIVE_REG = '__rasputinReg';
const identityObserve = (_siteId: unknown, value: unknown) => value;
const passthroughHit = () => 1;
const passthroughLeave = (_id: unknown, value: unknown) => value;
const passthroughThrow = () => {};
const passthroughDone = () => {};
const passthroughReg = () => {};

const installObserve = (observe: (siteId: string | number, value: unknown) => unknown) => {
	const guarded = (siteId: unknown, value: unknown) => {
		if (typeof siteId !== 'string' && typeof siteId !== 'number') return value;
		try {
			return observe(siteId, value);
		} catch {
			return value;
		}
	};
	Reflect.set(globalThis, OBSERVE_SYMBOL, guarded);
	Reflect.set(globalThis, OBSERVE_NAME, guarded);
};

const installLiteralRemember = (
	remember: (object: unknown, keys: unknown, values: unknown) => unknown,
) => {
	const guarded = (object: unknown, keys: unknown, values: unknown) => {
		try {
			return remember(object, keys, values);
		} catch {
			return object;
		}
	};
	Reflect.set(globalThis, STRUCT_NAME, guarded);
};

const installReactive = (recorder: ReactiveRecorder) => {
	Reflect.set(globalThis, REACTIVE_HIT, (id: unknown) => {
		if (typeof id !== 'number') return 1;
		try {
			return recorder.reactiveHit(id) ? 1 : 0;
		} catch {
			return 1;
		}
	});
	Reflect.set(globalThis, REACTIVE_LEAVE, (id: unknown, value: unknown) => {
		if (typeof id !== 'number') return value;
		try {
			return recorder.reactiveLeave(id, value);
		} catch {
			return value;
		}
	});
	Reflect.set(globalThis, REACTIVE_THROW, (id: unknown, error: unknown) => {
		if (typeof id !== 'number') return;
		try {
			recorder.reactiveThrow(id, error);
		} catch {
			// Recorder failures must not replace the application's error.
		}
	});
	Reflect.set(globalThis, REACTIVE_DONE, () => {
		try {
			recorder.reactiveDone();
		} catch {
			// Recorder failures must not replace the application's result.
		}
	});
	Reflect.set(globalThis, REACTIVE_REG, (entries: unknown) => {
		try {
			recorder.reactiveRegister(entries);
		} catch {
			// Registration failures must not break module evaluation.
		}
	});
};

const uninstallReactive = () => {
	Reflect.set(globalThis, REACTIVE_HIT, passthroughHit);
	Reflect.set(globalThis, REACTIVE_LEAVE, passthroughLeave);
	Reflect.set(globalThis, REACTIVE_THROW, passthroughThrow);
	Reflect.set(globalThis, REACTIVE_DONE, passthroughDone);
	Reflect.set(globalThis, REACTIVE_REG, passthroughReg);
};

export const RasputinBrowserInit = (options: BrowserInitOptions = {}) => {
	installed?.uninstall();
	const recorder = createBrowserRecorder(options);
	if (pendingIdentities.length > 0) {
		recorder.registerIdentities(pendingIdentities);
		pendingIdentities.length = 0;
	}
	const fromBuild = Reflect.get(globalThis, '__RASPUTIN_BUILD_IDENTITIES__');
	if (Array.isArray(fromBuild)) recorder.registerIdentities(fromBuild);
	if (Array.isArray(options.identities)) recorder.registerIdentities(options.identities);
	const uninstall = installBrowserExecutionRuntime(recorder.enter);
	installObserve(recorder.observe);
	installLiteralRemember(rememberKnownLiteral);
	installReactive(recorder);
	Reflect.set(globalThis, JSON_METHOD_NAME, invokeNativeJsonMethod);
	Reflect.set(globalThis, JSON_AWAIT_NAME, tagJsonAwaitResult);
	Reflect.set(globalThis, JSON_ADOPT_NAME, adoptAsyncJsonPromise);
	Reflect.set(globalThis, PROVENANCE_HANDLE_NAME, createProvenanceHandle);
	installed = {
		getState: recorder.getState,
		getErrorState: recorder.getErrorState,
		getHistory: recorder.getHistory,
		noteStateWrite: recorder.noteStateWrite,
		noteStateRead: recorder.noteStateRead,
		registerIdentities: recorder.registerIdentities,
		reset: recorder.reset,
		uninstall: () => {
			uninstall();
			Reflect.set(globalThis, OBSERVE_SYMBOL, identityObserve);
			Reflect.set(globalThis, OBSERVE_NAME, identityObserve);
			Reflect.set(globalThis, STRUCT_NAME, passthroughKnownLiteral);
			Reflect.set(globalThis, JSON_METHOD_NAME, passthroughNativeJsonMethod);
			Reflect.set(globalThis, JSON_AWAIT_NAME, passthroughJsonAwait);
			Reflect.set(globalThis, JSON_ADOPT_NAME, passthroughAdopt);
			Reflect.set(globalThis, PROVENANCE_HANDLE_NAME, passthroughProvenanceHandle);
			uninstallReactive();
			recorder.reset();
		},
	};
	const publicApi = {
		getState: recorder.getState,
		getErrorState: recorder.getErrorState,
		getHistory: recorder.getHistory,
		noteStateWrite: recorder.noteStateWrite,
		noteStateRead: recorder.noteStateRead,
	};
	Reflect.set(globalThis, '__rasputinRuntime', publicApi);
	const browserWindow = Reflect.get(globalThis, 'window');
	if (browserWindow && typeof browserWindow === 'object') {
		Reflect.set(browserWindow, '__rasputinRuntime', publicApi);
	}
	return {
		getState: recorder.getState,
		getErrorState: recorder.getErrorState,
		getHistory: recorder.getHistory,
	};
};

export const getBrowserRuntimeState = (): BrowserRuntimeState =>
	installed?.getState() ?? {
		open: [],
		recent: [],
		snapshots: [],
		history: [],
		stats: {
			functionCallsObserved: 0,
			functionCallsCaptured: 0,
			successfulExecutionsDiscarded: 0,
			errorSnapshots: 0,
			activeExecutions: 0,
			peakActiveExecutions: 0,
			activeEstimatedBytes: 0,
			peakActiveEstimatedBytes: 0,
			attributionInferred: 0,
			attributionInferredAmbiguous: 0,
			attributionUnlinked: 0,
			truncatedEvents: 0,
			truncatedStructural: 0,
			omittedValueObservations: 0,
			expressionObservations: 0,
			repeatedCallsSuppressed: 0,
			executionsDroppedUnderPressure: 0,
			reactiveCallbackInvocations: 0,
			reactiveRecordedEntries: 0,
			reactiveSparseCounted: 0,
			reactiveThrows: 0,
		},
	};

export const getBrowserErrorState = (error: unknown): ExecutionSnapshot | undefined =>
	installed?.getErrorState(error);

export const resetBrowserRuntime = () => {
	installed?.reset();
};

export const registerBrowserIdentities = (items: NonNullable<BrowserInitOptions['identities']>) => {
	if (installed) installed.registerIdentities(items);
	else pendingIdentities.push(...items);
};

Reflect.set(globalThis, '__rasputinRegisterIdentities', registerBrowserIdentities);

export const getBrowserHistory = (): HistoryRecord[] => installed?.getHistory() ?? [];

export const uninstallBrowserRuntime = () => {
	installed?.uninstall();
	installed = undefined;
	Reflect.deleteProperty(globalThis, '__rasputinRuntime');
	const browserWindow = Reflect.get(globalThis, 'window');
	if (browserWindow && typeof browserWindow === 'object') {
		Reflect.deleteProperty(browserWindow, '__rasputinRuntime');
	}
};

export const browserRuntimeIsInstalled = (): boolean => installed !== undefined;
