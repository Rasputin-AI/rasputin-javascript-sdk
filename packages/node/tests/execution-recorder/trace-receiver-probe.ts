import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';

const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });

const objectMethod = {
	value: 1,
	get() {
		return this.value;
	},
};
objectMethod.get = execution.trace('src/x.ts:get', objectMethod.get);

class Account {
	constructor(private readonly value: number) {}
	read() {
		return this.value;
	}
}
const account = new Account(2);
const read = execution.trace('src/x.ts:read', Account.prototype.read);

const callTarget = execution.trace('src/x.ts:call', function (this: { id: string }) {
	return this.id;
});

const applyTarget = execution.trace('src/x.ts:apply', function (this: { id: string }) {
	return this.id;
});

const bindTarget = execution.trace('src/x.ts:bind', function (this: { id: string }) {
	return this.id;
});

const strictTarget = execution.trace('src/x.ts:strict', function (this: unknown) {
	return this;
});

const token = { id: 'return' };
const returnTarget = execution.trace('src/x.ts:return', () => token);

const thrown = new Error('trace-error');
const throwTarget = execution.trace('src/x.ts:throw', () => {
	throw thrown;
});

let bodyRuns = 0;
const onceTarget = execution.trace('src/x.ts:once', () => {
	bodyRuns += 1;
	return bodyRuns;
});

function User(this: { name: string }, name: string) {
	this.name = name;
}
const TracedUser = execution.trace('src/x.ts:User', User);
let constructError = '';
try {
	// @ts-expect-error trace() is not a constructor
	new TracedUser('Ada');
} catch (error) {
	constructError = error instanceof Error ? error.message : String(error);
}

let thrownCaught: unknown;
try {
	throwTarget();
} catch (error) {
	thrownCaught = error;
}

const result = {
	methodThis: objectMethod.get(),
	classMethodThis: read.call(account),
	callThis: callTarget.call({ id: 'call-recv' }),
	applyThis: applyTarget.apply({ id: 'apply-recv' }),
	bindThis: bindTarget.bind({ id: 'bind-recv' })(),
	strictThis: strictTarget(),
	returnIdentity: returnTarget() === token,
	errorIdentity: thrownCaught === thrown,
	bodyRuns: onceTarget(),
	constructError,
};

process.stdout.write(JSON.stringify(result));
