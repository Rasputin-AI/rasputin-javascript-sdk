const SIGNAL_EXIT_CODES: Record<string, number> = { SIGTERM: 143, SIGINT: 130 };

const RASPUTIN_PROCESS_LISTENER = Symbol.for('rasputin.process.listener.v1');

const removeProcessListener = process.off.bind(process) as unknown as (
	event: string | symbol,
	listener: (...args: never[]) => void,
) => void;

type ShutdownEvent = 'beforeExit' | 'SIGTERM' | 'SIGINT';

const tagListener = <T extends object>(listener: T): T => {
	Object.defineProperty(listener, RASPUTIN_PROCESS_LISTENER, { value: true });
	return listener;
};

const hostProcessListenerCount = (event: ShutdownEvent): number => {
	const listeners =
		event === 'beforeExit' ? process.listeners('beforeExit') : process.listeners(event);
	return listeners.filter((listener) => !(RASPUTIN_PROCESS_LISTENER in listener)).length;
};

const exitAfterFlush = (done: Promise<void>, code: number) => {
	void done.finally(() => {
		process.exit(code);
	});
};

type ProcessShutdownParticipant = {
	onBeforeExit: () => void;
	onSignal: () => Promise<void>;
	dropRemaining: () => void;
};

const participants = new Set<ProcessShutdownParticipant>();
let installed = false;
let shuttingDown = false;

const onBeforeExit = tagListener(() => {
	for (const participant of participants) participant.onBeforeExit();
});

const handleSignal = (signal: 'SIGTERM' | 'SIGINT') => {
	if (shuttingDown) return;
	shuttingDown = true;
	const hostOwns = hostProcessListenerCount(signal) > 0;
	const snapshot = [...participants];
	const done = Promise.all(snapshot.map((participant) => participant.onSignal().catch(() => {})))
		.then(() => {
			for (const participant of snapshot) participant.dropRemaining();
		})
		.then(() => {});
	if (!hostOwns) exitAfterFlush(done, SIGNAL_EXIT_CODES[signal] ?? 143);
};

const onTerm = tagListener(() => {
	handleSignal('SIGTERM');
});
const onInt = tagListener(() => {
	handleSignal('SIGINT');
});

export const registerProcessShutdownHooks = (
	participant: ProcessShutdownParticipant,
): (() => void) => {
	participants.add(participant);
	if (!installed) {
		process.on('beforeExit', onBeforeExit);
		process.on('SIGTERM', onTerm);
		process.on('SIGINT', onInt);
		installed = true;
	}
	return () => {
		participants.delete(participant);
		if (participants.size > 0 || !installed) return;
		removeProcessListener('beforeExit', onBeforeExit);
		removeProcessListener('SIGTERM', onTerm);
		removeProcessListener('SIGINT', onInt);
		installed = false;
		shuttingDown = false;
	};
};
